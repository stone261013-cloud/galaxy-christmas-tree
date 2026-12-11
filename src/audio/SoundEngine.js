import { CHRISTMAS_TRACKS } from '../config/tracks.js';

const FIREWORK_SAMPLE_BASE = './audio/fireworks/';
const FIREWORK_SAMPLE_FILES = {
  lift: ['lift1.mp3', 'lift2.mp3', 'lift3.mp3'],
  burst: ['burst1.mp3', 'burst2.mp3'],
  burstSmall: ['burst-sm-1.mp3', 'burst-sm-2.mp3'],
  crackle: ['crackle1.mp3'],
  crackleSmall: ['crackle-sm-1.mp3'],
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const IOS_SILENT_WAV =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAAAAAAAA';

function decodeAudioCompat(ctx, arrayBuffer) {
  return new Promise((resolve, reject) => {
    const maybePromise = ctx.decodeAudioData(arrayBuffer, resolve, reject);
    if (maybePromise && typeof maybePromise.then === 'function') {
      maybePromise.then(resolve, reject);
    }
  });
}

export class SoundEngine {
  constructor(options = {}) {
    this.onChange = options.onChange || (() => {});
    this.enabled = true;
    this.readyToPlay = !options.deferStart;
    this.currentTrackIdx = 0;
    this.noteStep = 0;
    this.musicTimer = 0;
    this.fileMusic = null;      // 正在播放的 <audio>（真实音频曲目）
    this._fileAudio = null;
    this._fileSource = null;
    this.suspendedByPage = false;

    this.ctx = null;
    this.masterGain = null;
    this.musicGain = null;
    this.sfxGain = null;
    this.noiseBuffer = null;
    this.samples = {
      lift: [],
      burst: [],
      burstSmall: [],
      crackle: [],
      crackleSmall: [],
    };
    this._samplesPromise = null;
    this._preloadTimer = 0;
    this._duckRestoreTimer = 0;
    this._lastLiftMs = 0;
    this.lastSparkMs = 0;
    this.sparkIndex = 0;
    this._iosHtmlAudio = null;
  }

  get isPlaying() {
    return Boolean(
      this.enabled &&
      this.ctx &&
      this.ctx.state === 'running' &&
      !this.suspendedByPage &&
      this.musicTimer
    );
  }

  get isPendingUnlock() {
    return Boolean(this.enabled && !this.suspendedByPage && !this.isPlaying);
  }

  get currentTrack() {
    return CHRISTMAS_TRACKS[this.currentTrackIdx] || CHRISTMAS_TRACKS[0];
  }

  setOnChange(cb) {
    this.onChange = cb || (() => {});
  }

  _emitChange() {
    this.onChange(this.isPlaying);
  }

  _getAudioContextCtor() {
    return globalThis.AudioContext || globalThis.webkitAudioContext || null;
  }

  _isIOS() {
    const nav = globalThis.navigator;
    if (!nav) return false;
    const ua = nav.userAgent || '';
    return /iPhone|iPad|iPod/i.test(ua) || (nav.platform === 'MacIntel' && (nav.maxTouchPoints || 0) > 1);
  }

  _configureAudioSession() {
    try {
      const session = globalThis.navigator?.audioSession;
      if (session && session.type !== 'playback') {
        session.type = 'playback';
      }
    } catch {}
  }

  _primeIOSAudio(ctx) {
    if (!globalThis.navigator?.audioSession && typeof globalThis.Audio === 'function') {
      try {
        if (!this._iosHtmlAudio) {
          const el = new globalThis.Audio(IOS_SILENT_WAV);
          el.playsInline = true;
          el.setAttribute?.('playsinline', '');
          el.setAttribute?.('webkit-playsinline', '');
          this._iosHtmlAudio = el;
        }
        const p = this._iosHtmlAudio.play?.();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch {}
    }
    if (ctx && typeof ctx.createBuffer === 'function' && typeof ctx.createBufferSource === 'function') {
      try {
        const silent = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = silent;
        src.connect(ctx.destination);
        src.start(0);
      } catch {}
    }
  }

  ensureAudio() {
    if (!this.ctx) {
      const AudioCtx = this._getAudioContextCtor();
      if (!AudioCtx) return null;

      this._configureAudioSession();
      const ctx = new AudioCtx();
      this.ctx = ctx;

      ctx.addEventListener?.('statechange', () => {
        if (this.enabled && this.readyToPlay && ctx.state === 'running' && !this.suspendedByPage && !this.musicTimer && !this.fileMusic) {
          this.startMusicPlayback();
        } else {
          this._emitChange();
        }
      });

      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = 0.85;
      this.masterGain.connect(ctx.destination);

      this.musicGain = ctx.createGain();
      this.musicGain.gain.value = 0.9;
      this.musicGain.connect(this.masterGain);

      const sfxOut = typeof ctx.createDynamicsCompressor === 'function'
        ? (() => {
            const comp = ctx.createDynamicsCompressor();
            comp.threshold.value = -10;
            comp.knee.value = 16;
            comp.ratio.value = 4;
            comp.attack.value = 0.003;
            comp.release.value = 0.18;
            comp.connect(this.masterGain);
            return comp;
          })()
        : this.masterGain;

      this.sfxGain = ctx.createGain();
      this.sfxGain.gain.value = 0.95;
      this.sfxGain.connect(sfxOut);

      const rate = ctx.sampleRate || 44100;
      const len = Math.max(1, Math.floor(rate * 0.2));
      const buf = ctx.createBuffer(1, len, rate);
      const data = buf.getChannelData(0);
      for (let i = 0; i < len; i++) {
        data[i] = Math.random() * 2 - 1;
      }
      this.noiseBuffer = buf;
    }

    return this.ctx;
  }

  _scheduleFireworkPreload() {
    if (this._samplesPromise || this._preloadTimer) return;
    this._preloadTimer = globalThis.setTimeout(() => {
      this._preloadTimer = 0;
      this.preloadFireworkSamples();
    }, 600);
  }

  preloadFireworkSamples() {
    if (this._samplesPromise) return this._samplesPromise;
    const ctx = this.ctx;
    if (!ctx || typeof ctx.decodeAudioData !== 'function' || typeof globalThis.fetch !== 'function') {
      return Promise.resolve(this.samples);
    }

    const tasks = [];
    for (const [group, files] of Object.entries(FIREWORK_SAMPLE_FILES)) {
      for (const file of files) {
        tasks.push(
          globalThis.fetch(FIREWORK_SAMPLE_BASE + file)
            .then((res) => (res.ok ? res.arrayBuffer() : null))
            .then((buf) => (buf && this.ctx ? decodeAudioCompat(this.ctx, buf) : null))
            .then((audioBuffer) => {
              if (audioBuffer) this.samples[group].push(audioBuffer);
            })
            .catch(() => {
              // 忽略单条样本网络或解码失败，保留兜底合成音
            })
        );
      }
    }

    this._samplesPromise = Promise.all(tasks).then(() => this.samples);
    return this._samplesPromise;
  }

  _playSample(group, { pan = 0, volume = 0.75, rateMin = 0.92, rateMax = 1.10, delay = 0 } = {}) {
    const ctx = this.ctx;
    const pool = this.samples[group];
    if (!ctx || !this.sfxGain || !pool?.length) return false;

    const buffer = pool[Math.floor(Math.random() * pool.length)];
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    if (src.playbackRate) {
      src.playbackRate.value = rateMin + Math.random() * (rateMax - rateMin);
    }

    const gain = ctx.createGain();
    gain.gain.value = volume;

    src.connect(gain);
    if (pan && typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.value = clamp(pan, -0.85, 0.85);
      gain.connect(panner);
      panner.connect(this.sfxGain);
    } else {
      gain.connect(this.sfxGain);
    }

    src.start(ctx.currentTime + delay);
    return true;
  }

  _duckMusic(durationSec = 2.4) {
    if (this.ctx && this.musicGain) {
      const now = this.ctx.currentTime;
      this.musicGain.gain.cancelScheduledValues(now);
      this.musicGain.gain.setValueAtTime(this.musicGain.gain.value, now);
      this.musicGain.gain.linearRampToValueAtTime(0.48, now + 0.14);
    }

    globalThis.clearTimeout(this._duckRestoreTimer);
    this._duckRestoreTimer = globalThis.setTimeout(() => {
      if (!this.ctx || !this.musicGain) return;
      const t = this.ctx.currentTime;
      this.musicGain.gain.cancelScheduledValues(t);
      this.musicGain.gain.setValueAtTime(this.musicGain.gain.value, t);
      this.musicGain.gain.linearRampToValueAtTime(0.9, t + 0.8);
    }, durationSec * 1000);
  }

  // 主音色：sine 基频 + 2× triangle 双振荡器钟琴音色
  playBellNote(freq, duration = 0.45, volume = 0.14, delay = 0, destination = this.musicGain, pan = 0) {
    const ctx = this.ctx;
    if (!ctx || !freq || !destination) return [];
    const start = ctx.currentTime + delay;

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(volume, start + 0.008);
    env.gain.exponentialRampToValueAtTime(0.0001, start + duration);
    if (pan && typeof ctx.createStereoPanner === 'function') {
      const panner = ctx.createStereoPanner();
      panner.pan.value = clamp(pan, -0.85, 0.85);
      env.connect(panner);
      panner.connect(destination);
    } else {
      env.connect(destination);
    }

    const osc1 = ctx.createOscillator();
    osc1.type = 'sine';
    osc1.frequency.setValueAtTime(freq, start);
    osc1.connect(env);
    osc1.start(start);
    osc1.stop(start + duration + 0.02);

    const osc2 = ctx.createOscillator();
    osc2.type = 'triangle';
    osc2.frequency.setValueAtTime(freq * 2, start);
    const overGain = ctx.createGain();
    overGain.gain.value = 0.24;
    osc2.connect(overGain);
    overGain.connect(env);
    osc2.start(start);
    osc2.stop(start + duration + 0.02);
    return [osc1, osc2];
  }

  // 每 8 拍叠一个 triangle 三和弦铺底（Warm Pad）
  playWarmPad(chord, duration = 1.9, volume = 0.045) {
    const ctx = this.ctx;
    if (!ctx || !this.musicGain || !chord?.length) return;
    const now = ctx.currentTime;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(950, now);

    const env = ctx.createGain();
    env.gain.setValueAtTime(0.0001, now);
    env.gain.linearRampToValueAtTime(volume, now + Math.min(0.28, duration * 0.2));
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    filter.connect(env);
    env.connect(this.musicGain);

    for (const freq of chord) {
      const osc = ctx.createOscillator();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now);
      osc.connect(filter);
      osc.start(now);
      osc.stop(now + duration + 0.03);
    }
  }

  // 每 2 拍叠一段 5800 Hz 高通滤波短白噪声模拟雪橇铃沙锤
  playSleighShaker(duration = 0.065, volume = 0.045) {
    const ctx = this.ctx;
    if (!ctx || !this.musicGain || !this.noiseBuffer) return;
    const now = ctx.currentTime;

    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;

    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.setValueAtTime(5800, now);

    const env = ctx.createGain();
    env.gain.setValueAtTime(volume, now);
    env.gain.exponentialRampToValueAtTime(0.0001, now + duration);

    src.connect(hp);
    hp.connect(env);
    env.connect(this.musicGain);
    src.start(now);
    src.stop(now + duration + 0.01);
  }

  startMusicPlayback() {
    this.stopMusicPlayback();
    if (!this.enabled || !this.readyToPlay || this.suspendedByPage || !this.ctx || this.ctx.state !== 'running') return;

    const track = this.currentTrack;

    // 有 src 的曲目走真实音频文件（经由 musicGain，淡入淡出与闪避都复用同一条链路）
    if (track.src) {
      this._startFileMusic(track);
      this._scheduleFireworkPreload();
      this._emitChange();
      return;
    }

    const tick = () => {
      if (!this.enabled || this.suspendedByPage || !this.ctx || this.ctx.state !== 'running') return;
      const freq = track.melody[this.noteStep % track.melody.length];
      if (freq > 0) {
        this.playBellNote(freq, (track.tempoMs / 1000) * 1.9, 0.14);
      }
      if (this.noteStep % 8 === 0) {
        const barIdx = Math.floor((this.noteStep % track.melody.length) / 8);
        this.playWarmPad(track.chords[barIdx % track.chords.length], (track.tempoMs * 8) / 1000, 0.045);
        this.playBellNote(track.bass[barIdx % track.bass.length], (track.tempoMs * 6) / 1000, 0.075);
      }
      if (track.sleighBell && this.noteStep % 2 === 0) {
        this.playSleighShaker();
      }
      this.noteStep++;
    };

    tick();
    this.musicTimer = globalThis.setInterval(tick, track.tempoMs);
    this._scheduleFireworkPreload();
    this._emitChange();
  }

  /**
   * 播放真实音频文件（mp3）。用 <audio> 走 createMediaElementSource 接进 musicGain，
   * 这样静音、闪避（放烟花时压低音乐）和主音量都跟合成曲目共用一套逻辑。
   */
  _startFileMusic(track) {
    if (typeof Audio === 'undefined' || !this.ctx) return;
    if (!this._fileAudio) {
      const audio = new Audio();
      audio.loop = true;
      audio.preload = 'auto';
      audio.playsInline = true;
      this._fileAudio = audio;
    }
    const audio = this._fileAudio;

    // 预热阶段可能已经建好了 <audio>，这里只补接入增益节点这一步
    if (!this._fileSource) {
      try {
        this._fileSource = this.ctx.createMediaElementSource(audio);
        this._fileSource.connect(this.musicGain);
      } catch {
        this._fileSource = null;
      }
    }
    if (!this._fileSource) audio.volume = 0.6;

    const baseUrl = globalThis.location?.href || 'http://localhost/';
    const url = new URL(track.src, baseUrl).href;
    if (audio.src !== url) audio.src = url;
    this.fileMusic = audio;
    const started = audio.play();
    if (started?.catch) started.catch(() => {});
  }

  stopMusicPlayback() {
    if (this.musicTimer) {
      globalThis.clearInterval(this.musicTimer);
      this.musicTimer = 0;
    }
    if (this.fileMusic) {
      try {
        this.fileMusic.pause();
      } catch {}
      this.fileMusic = null;
    }
  }

  // 真实录制烟花音效：升空呼啸（lift）
  playFireworkLaunch({ pan = 0, big = false } = {}) {
    if (!this.enabled || this.suspendedByPage || !this.ctx || this.ctx.state !== 'running') return false;
    if (!this._samplesPromise) this.preloadFireworkSamples();
    const nowMs = globalThis.performance?.now?.() ?? Date.now();
    if (nowMs - this._lastLiftMs < 45) return false;
    this._lastLiftMs = nowMs;

    const played = this._playSample('lift', {
      pan,
      volume: big ? 0.56 : 0.42,
      rateMin: 0.90,
      rateMax: 1.12,
    });
    if (played) this._duckMusic(2.2);
    return played;
  }

  // 真实录制烟花音效：空中炸响（burst）+ 延迟散落噼啪（crackle）
  playFireworkBurst({ pan = 0, big = false } = {}) {
    if (!this.enabled || this.suspendedByPage || !this.ctx || this.ctx.state !== 'running') return false;
    if (!this._samplesPromise) this.preloadFireworkSamples();
    const primary = big ? 'burst' : 'burstSmall';
    const fallback = big ? 'burstSmall' : 'burst';
    const played =
      this._playSample(primary, {
        pan,
        volume: big ? 0.95 : 0.72,
        rateMin: 0.88,
        rateMax: 1.10,
      }) ||
      this._playSample(fallback, {
        pan,
        volume: big ? 0.95 : 0.72,
        rateMin: 0.88,
        rateMax: 1.10,
      });

    if (played) {
      this._duckMusic(2.6);
      if (big || Math.random() < 0.65) {
        const crackleGroup = big ? 'crackle' : 'crackleSmall';
        const crackleFallback = big ? 'crackleSmall' : 'crackle';
        const crackleOpts = {
          pan: clamp(pan + (Math.random() - 0.5) * 0.35, -0.85, 0.85),
          volume: big ? 0.52 : 0.34,
          rateMin: 0.92,
          rateMax: 1.08,
          delay: 0.14 + Math.random() * 0.12,
        };
        this._playSample(crackleGroup, crackleOpts) || this._playSample(crackleFallback, crackleOpts);
      }
      return true;
    }

    this.playSfx('firework');
    return false;
  }

  // 合成音效：共 5 种（flip / explode / gather / theme / firework 兜底）
  playSfx(type) {
    if (!this.enabled || this.suspendedByPage) return;
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running' || !this.sfxGain) return;

    if (type === 'flip') {
      this.playBellNote(1046.5, 0.24, 0.12, 0, this.sfxGain);
      this.playBellNote(1318.5, 0.30, 0.12, 0.07, this.sfxGain);
    } else if (type === 'explode') {
      [659.3, 783.99, 1046.5, 1318.5, 2093].forEach((f, idx) => {
        this.playBellNote(f, 0.42, 0.12, idx * 0.055, this.sfxGain);
      });
    } else if (type === 'gather') {
      [1568, 1318.5, 1046.5, 659.3].forEach((f, idx) => {
        this.playBellNote(f, 0.38, 0.12, idx * 0.06, this.sfxGain);
      });
    } else if (type === 'theme') {
      [784, 1046.5, 1318.5, 1568].forEach((f, idx) => {
        this.playBellNote(f, 0.35, 0.11, idx * 0.055, this.sfxGain);
      });
    } else if (type === 'firework') {
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(210, now);
      osc.frequency.exponentialRampToValueAtTime(48, now + 0.22);

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.24, now);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.24);

      osc.connect(gain);
      gain.connect(this.sfxGain);
      osc.start(now);
      osc.stop(now + 0.25);

      [1568, 1975.5, 2349.3].forEach((f, idx) => {
        this.playBellNote(f, 0.42, 0.12, 0.04 + idx * 0.055, this.sfxGain);
      });
    }
  }

  playFireworkEvent(type, detail = {}) {
    if (type === 'launch') this.playFireworkLaunch(detail);
    else if (type === 'burst') this.playFireworkBurst(detail);
    else if (type === 'chime') this.playSfx('theme');
  }

  playSpark() {
    if (!this.enabled || this.suspendedByPage || !this.ctx || this.ctx.state !== 'running') return;
    const nowMs = globalThis.performance?.now?.() ?? Date.now();
    if (nowMs - this.lastSparkMs < 75) return;
    this.lastSparkMs = nowMs;
    const scale = [1046.5, 1174.66, 1318.51, 1567.98, 1760.0];
    this.playBellNote(scale[this.sparkIndex++ % scale.length], 0.28, 0.08, 0, this.sfxGain);
  }

  markSceneReady() {
    if (this.readyToPlay) return;
    this.readyToPlay = true;
    if (!this.enabled || this.suspendedByPage) return;
    if (this.ctx?.state === 'running') {
      if (!this.musicTimer && !this.fileMusic) this.startMusicPlayback();
      return;
    }
    this.unlock({ fromGesture: false });
  }

  async unlock({ fromGesture = true } = {}) {
    if (!this.enabled || this.suspendedByPage) return false;

    // 必须在任何 await 之前同步调用 play()：
    // 移动端（尤其 iOS / 微信）一旦先 await（比如等 AudioContext.resume），
    // 浏览器会认为用户手势已经失效，play() 静默失败——表现就是「点了没声音，切歌才响」。
    if (fromGesture) this._primeFilePlayback();

    if (this.isPlaying) return true;

    const isIOS = this._isIOS();
    if (isIOS && !fromGesture && !this.ctx) {
      return false;
    }

    this._configureAudioSession();
    const ctx = this.ensureAudio();
    if (isIOS && fromGesture && ctx && ctx.state !== 'running') {
      this._primeIOSAudio(ctx);
    }
    if (ctx && ctx.state !== 'running' && ctx.state !== 'closed' && typeof ctx.resume === 'function') {
      try {
        await ctx.resume();
      } catch {
        // 浏览器尚未解锁手势时等待下次交互
      }
    }
    if (!this.enabled || this.suspendedByPage) return false;
    if (this.readyToPlay && ctx?.state === 'running' && !this.musicTimer && !this.fileMusic) {
      this.startMusicPlayback();
    }
    this._emitChange();
    return this.isPlaying;
  }

  /**
   * 用户手势的同步栈里先把 <audio> 播起来。
   * 只负责「解锁」，声音是否继续由 startMusicPlayback 接管。
   */
  _primeFilePlayback() {
    const track = this.currentTrack;
    if (!track?.src || typeof Audio === 'undefined') return;
    if (!this._fileAudio) this.warmUpMusic();
    const audio = this._fileAudio;
    if (!audio) return;
    const baseUrl = globalThis.location?.href || 'http://localhost/';
    const url = new URL(track.src, baseUrl).href;
    if (audio.src !== url) audio.src = url;
    try {
      const started = audio.play();
      if (started?.catch) started.catch(() => {});
    } catch {}
  }

  /**
   * 预热默认曲目的音频：提前把字节拉进缓冲区，
   * 用户第一次点开音乐时就不用等 TTFB 和首段缓冲了。
   */
  warmUpMusic() {
    const track = this.currentTrack;
    if (!track?.src || typeof Audio === 'undefined') return false;
    const conn = globalThis.navigator?.connection;
    if (conn?.saveData || conn?.effectiveType === 'slow-2g' || conn?.effectiveType === '2g') return false;

    if (!this._fileAudio) {
      const audio = new Audio();
      audio.loop = true;
      audio.preload = 'auto';
      audio.playsInline = true;
      this._fileAudio = audio;
    }
    const baseUrl = globalThis.location?.href || 'http://localhost/';
    const url = new URL(track.src, baseUrl).href;
    if (this._fileAudio.src !== url) {
      this._fileAudio.src = url;
      try {
        this._fileAudio.load();
      } catch {}
    }
    return true;
  }

  /** 按 id 指定当前曲目（用于配置默认播放），返回是否切换成功 */
  setTrackById(id) {
    const index = CHRISTMAS_TRACKS.findIndex((track) => track.id === id);
    if (index < 0) return false;
    if (index === this.currentTrackIdx) return true;
    this.currentTrackIdx = index;
    this.noteStep = 0;
    if (this.musicTimer || this.fileMusic) this.startMusicPlayback();
    this._emitChange();
    return true;
  }
  async nextTrack() {
    this.currentTrackIdx = (this.currentTrackIdx + 1) % CHRISTMAS_TRACKS.length;
    this.noteStep = 0;
    this.enabled = true;
    this.readyToPlay = true;
    this.stopMusicPlayback();
    await this.unlock({ fromGesture: true });
    if (this.enabled && this.ctx?.state === 'running' && !this.musicTimer && !this.fileMusic) {
      this.startMusicPlayback();
    }
    this._emitChange();
    return this.currentTrack;
  }

  async toggle() {
    if (this.isPlaying) {
      this.enabled = false;
      this.stopMusicPlayback();
      this._emitChange();
      return false;
    }

    this.enabled = true;
    this.readyToPlay = true;
    await this.unlock({ fromGesture: true });
    return this.isPlaying;
  }

  async setPageHidden(hidden) {
    this.suspendedByPage = Boolean(hidden);

    if (this.suspendedByPage) {
      this.stopMusicPlayback();
      if (this.ctx?.state === 'running' && typeof this.ctx.suspend === 'function') {
        try {
          await this.ctx.suspend();
        } catch {}
      }
      this._emitChange();
      return;
    }

    if (this.enabled) {
      this._configureAudioSession();
      if (this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed' && typeof this.ctx.resume === 'function') {
        try {
          await this.ctx.resume();
        } catch {}
      }
      if (this.readyToPlay && this.ctx?.state === 'running') {
        this.startMusicPlayback();
      }
    }
    this._emitChange();
  }

  dispose() {
    this.stopMusicPlayback();
    this._iosHtmlAudio = null;
    globalThis.clearTimeout(this._preloadTimer);
    this._preloadTimer = 0;
    globalThis.clearTimeout(this._duckRestoreTimer);
    if (this.ctx && typeof this.ctx.close === 'function') {
      try {
        this.ctx.close();
      } catch {}
    }
    this.ctx = null;
  }
}
