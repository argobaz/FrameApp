// Hidden recorder window: captures the screen and audio, and streams MediaRecorder chunks to
// the main process. All audio runs through a Web Audio mixer, so system audio and microphone
// can be switched on/off and re-leveled while recording.
'use strict';

let session = 0; //   bumped on every start/stop, so stale async work is dropped
let recId = null; //  id of the recording this window is working on (echoed in every message)
let mediaRecorder = null;
let streams = [];
let audioCtx = null;
let mixDest = null;
let micStream = null;
let levelTimer = 0;
let discard = false;
let writeChain = Promise.resolve();
let chosenMime = '';
let hasAudio = false;
const gains = { sys: null, mic: null };
const analysers = { sys: null, mic: null };
let audio = { sys: true, mic: false, sysVol: 1, micVol: 1, micDeviceId: 'default' };

const send = (channel, payload = {}) => api.send(channel, { recId, ...payload });

function pickMime(withAudio) {
  const candidates = withAudio
    ? ['video/mp4;codecs=avc1,mp4a.40.2', 'video/webm;codecs=h264,opus', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm']
    : ['video/mp4;codecs=avc1', 'video/webm;codecs=h264', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
  return candidates.find((m) => MediaRecorder.isTypeSupported(m)) || '';
}

function cleanup() {
  clearInterval(levelTimer);
  levelTimer = 0;
  streams.forEach((s) => s.getTracks().forEach((t) => t.stop()));
  streams = [];
  micStream = null;
  gains.sys = gains.mic = analysers.sys = analysers.mic = null;
  if (audioCtx) { audioCtx.close().catch(() => {}); audioCtx = null; }
  mixDest = null;
  mediaRecorder = null;
}

async function getScreen(fps, sourceId) {
  try {
    // System audio is always captured; while it is "off" its volume is simply zero.
    return await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: fps, max: fps } }, audio: true });
  } catch {
    // Fallback: the older Chromium desktop-capture constraints.
    return navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'desktop' } },
      video: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId: sourceId, maxFrameRate: fps } },
    });
  }
}

function addSource(key, stream) {
  const source = audioCtx.createMediaStreamSource(stream);
  const gain = audioCtx.createGain();
  gain.gain.value = 0;
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  source.connect(gain);
  gain.connect(mixDest);
  gain.connect(analyser);
  gains[key] = gain;
  analysers[key] = analyser;
}

function applyGains() {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  if (gains.sys) gains.sys.gain.setTargetAtTime(audio.sys ? audio.sysVol : 0, t, 0.015);
  if (gains.mic) gains.mic.gain.setTargetAtTime(audio.mic ? audio.micVol : 0, t, 0.015);
}

async function openMic(isAlive) {
  if (micStream) return true;
  try {
    const deviceId = audio.micDeviceId && audio.micDeviceId !== 'default' ? { exact: audio.micDeviceId } : undefined;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { deviceId, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    if (!isAlive() || !audioCtx) { stream.getTracks().forEach((t) => t.stop()); return false; }
    micStream = stream;
    streams.push(stream);
    addSource('mic', stream);
    applyGains();
    return true;
  } catch (e) {
    send('rec:warn', { message: `Couldn't open the microphone: ${e.message || e}` });
    return false;
  }
}

const audioStatus = () => ({ ...audio, sysOk: !!gains.sys, micOk: !!gains.mic });

const levelBuf = new Float32Array(512);
function level(analyser) {
  if (!analyser) return 0;
  analyser.getFloatTimeDomainData(levelBuf);
  let sum = 0;
  for (let i = 0; i < levelBuf.length; i++) sum += levelBuf[i] * levelBuf[i];
  return Math.min(1, Math.sqrt(sum / levelBuf.length) * 4);
}

window.__frameappStart = async (opts) => {
  const mySession = ++session;
  const alive = () => mySession === session;
  recId = opts.recId;
  discard = false;
  writeChain = Promise.resolve();
  audio = {
    sys: !!opts.systemAudio, mic: !!opts.mic,
    sysVol: opts.sysVol ?? 1, micVol: opts.micVol ?? 1, micDeviceId: opts.micDeviceId,
  };
  try {
    const display = await getScreen(opts.fps, opts.sourceId);
    if (!alive()) { display.getTracks().forEach((t) => t.stop()); return; }
    streams.push(display);
    const videoTrack = display.getVideoTracks()[0];
    if (!videoTrack) throw new Error('No video track was captured.');
    try { videoTrack.contentHint = 'detail'; } catch { /* optional */ }

    // Stereo mixer: system audio + microphone.
    audioCtx = new AudioContext({ sampleRate: 48000 });
    mixDest = audioCtx.createMediaStreamDestination();
    mixDest.channelCount = 2;
    mixDest.channelCountMode = 'explicit';
    mixDest.channelInterpretation = 'speakers';
    const sysTrack = display.getAudioTracks()[0] || null;
    if (sysTrack) addSource('sys', new MediaStream([sysTrack]));
    else if (audio.sys) send('rec:warn', { message: "System audio couldn't be captured." });
    if (audio.mic && !(await openMic(alive))) audio.mic = false;
    if (!alive()) { cleanup(); return; }
    applyGains();

    const audioTrack = mixDest.stream.getAudioTracks()[0];
    hasAudio = !!audioTrack;
    chosenMime = pickMime(hasAudio);
    const recorder = new MediaRecorder(new MediaStream(audioTrack ? [videoTrack, audioTrack] : [videoTrack]), {
      mimeType: chosenMime || undefined,
      videoBitsPerSecond: opts.bitrate,
      audioBitsPerSecond: 192000,
    });
    mediaRecorder = recorder;
    chosenMime = recorder.mimeType || chosenMime;
    const myRecId = recId;

    recorder.ondataavailable = (e) => {
      if (!e.data || !e.data.size || discard) return;
      const blob = e.data;
      writeChain = writeChain
        .then(async () => api.invoke('rec:chunk', myRecId, await blob.arrayBuffer()))
        .catch(() => {});
    };
    recorder.onstop = async () => {
      await writeChain;
      const info = { mime: chosenMime, hasAudio, discarded: discard };
      if (mediaRecorder === recorder) cleanup();
      api.send('rec:stopped', { recId: myRecId, ...info });
    };
    recorder.onerror = (e) => {
      api.send('rec:error', { recId: myRecId, message: (e.error && e.error.message) || 'Recorder error' });
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* already stopped */ }
    };
    // The captured screen went away (e.g. a monitor was unplugged): finish with what we have.
    videoTrack.onended = () => { try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* ignore */ } };

    recorder.start(1000);
    levelTimer = setInterval(() => {
      send('rec:levels', { sys: audio.sys ? level(analysers.sys) : 0, mic: audio.mic ? level(analysers.mic) : 0 });
    }, 100);
    send('rec:started', { mime: chosenMime, hasAudio, audio: audioStatus() });
  } catch (e) {
    if (!alive()) return;
    cleanup();
    send('rec:error', { message: e.message || String(e), fatal: true });
  }
};

// Live audio changes while recording: { sys?, mic?, sysVol?, micVol? }
window.__frameappAudio = async (patch) => {
  Object.assign(audio, patch);
  if (audio.mic && !micStream && audioCtx) {
    const mySession = session;
    if (!(await openMic(() => mySession === session))) audio.mic = false;
  }
  applyGains();
  return audioStatus();
};

window.__frameappStop = (discardIt) => {
  discard = !!discardIt;
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop();
    return;
  }
  // Nothing is being recorded (a start may still be pending): cancel it and report back.
  session++;
  cleanup();
  send('rec:stopped', { mime: chosenMime, hasAudio, discarded: true });
};
window.__frameappPause = () => { if (mediaRecorder && mediaRecorder.state === 'recording') mediaRecorder.pause(); };
window.__frameappResume = () => { if (mediaRecorder && mediaRecorder.state === 'paused') mediaRecorder.resume(); };

// Used by the self-test to make sure nothing keeps capturing in the background.
window.__frameappStatus = () => ({
  session,
  recId,
  recorder: mediaRecorder ? mediaRecorder.state : 'none',
  liveTracks: streams.reduce((n, s) => n + s.getTracks().filter((t) => t.readyState === 'live').length, 0),
});
