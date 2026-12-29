/**
 * i18n dictionary fragment — reading-view text-to-speech. Namespace: readerTts.*
 * `zh` is keyed against `en` so a missing translation is a type error.
 */
export const en = {
  "readerTts.play": "Read aloud",
  "readerTts.readSelection": "Read selection aloud",
  "readerTts.pause": "Pause",
  "readerTts.stop": "Stop",
  "readerTts.rate": "Speed",
  "readerTts.rateAria": "Speech speed",
  "readerTts.voice": "Voice",
  "readerTts.voiceDefault": "System default",
  "readerTts.voiceFallback": "No Chinese voice is available — speaking with the system default voice.",
  "readerTts.unsupported": "Speech synthesis is not available in this window.",
  "readerTts.empty": "There is nothing to read in this view.",
  "readerTts.statusSpeaking": "Reading {current} of {total}",
  "readerTts.statusPaused": "Paused",
  "readerTts.statusEnded": "Finished",
  "readerTts.statusIdle": "Ready to read aloud",
} as const;

export const zh: Record<keyof typeof en, string> = {
  "readerTts.play": "朗读",
  "readerTts.readSelection": "朗读所选",
  "readerTts.pause": "暂停",
  "readerTts.stop": "停止",
  "readerTts.rate": "语速",
  "readerTts.rateAria": "朗读语速",
  "readerTts.voice": "音色",
  "readerTts.voiceDefault": "系统默认",
  "readerTts.voiceFallback": "没有可用的中文音色——正在使用系统默认音色朗读。",
  "readerTts.unsupported": "当前窗口不支持语音合成。",
  "readerTts.empty": "当前视图没有可朗读的内容。",
  "readerTts.statusSpeaking": "正在朗读 {current} / {total}",
  "readerTts.statusPaused": "已暂停",
  "readerTts.statusEnded": "朗读结束",
  "readerTts.statusIdle": "准备朗读",
};
