// Twilio Media Streams bhejta hai: 8kHz, 8-bit mu-law audio (base64 encoded)
// Gemini Live API chahti hai: 16-bit PCM, 16kHz, little-endian (input)
// Gemini Live API bhejti hai: 16-bit PCM, 24kHz, little-endian (output)
// Is file me dono taraf ka conversion + resampling hota hai.

const MULAW_BIAS = 0x84;
const MULAW_MAX = 0x7fff;

// mu-law byte -> 16-bit PCM sample
function mulawToLinear(mulawByte) {
  mulawByte = ~mulawByte & 0xff;
  const sign = mulawByte & 0x80;
  const exponent = (mulawByte >> 4) & 0x07;
  const mantissa = mulawByte & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  return sign ? -sample : sample;
}

// 16-bit PCM sample -> mu-law byte
function linearToMulaw(sample) {
  let sign = (sample >> 8) & 0x80;
  if (sign !== 0) sample = -sample;
  if (sample > MULAW_MAX) sample = MULAW_MAX;
  sample += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (sample & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {}

  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  const mulawByte = ~(sign | (exponent << 4) | mantissa) & 0xff;
  return mulawByte;
}

// Twilio se aaya base64 mu-law chunk -> Int16Array PCM @ 8kHz
function mulawBase64ToPcm16(base64Payload) {
  const mulawBuffer = Buffer.from(base64Payload, "base64");
  const pcm = new Int16Array(mulawBuffer.length);
  for (let i = 0; i < mulawBuffer.length; i++) {
    pcm[i] = mulawToLinear(mulawBuffer[i]);
  }
  return pcm;
}

// PCM16 @ 8kHz -> mu-law base64 (Twilio ko wapas bhejne ke liye)
function pcm16ToMulawBase64(pcm16Array) {
  const mulawBuffer = Buffer.alloc(pcm16Array.length);
  for (let i = 0; i < pcm16Array.length; i++) {
    mulawBuffer[i] = linearToMulaw(pcm16Array[i]);
  }
  return mulawBuffer.toString("base64");
}

// Simple linear-interpolation resampler (production-grade nahi, lekin
// speech ke liye kaafi accha kaam karta hai aur koi extra dependency nahi chahiye)
function resamplePcm16(inputSamples, inputRate, outputRate) {
  if (inputRate === outputRate) return inputSamples;
  const ratio = inputRate / outputRate;
  const outputLength = Math.floor(inputSamples.length / ratio);
  const output = new Int16Array(outputLength);
  for (let i = 0; i < outputLength; i++) {
    const srcIndex = i * ratio;
    const idxLow = Math.floor(srcIndex);
    const idxHigh = Math.min(idxLow + 1, inputSamples.length - 1);
    const frac = srcIndex - idxLow;
    output[i] = Math.round(inputSamples[idxLow] * (1 - frac) + inputSamples[idxHigh] * frac);
  }
  return output;
}

function int16ArrayToBuffer(int16Array) {
  const buffer = Buffer.alloc(int16Array.length * 2);
  for (let i = 0; i < int16Array.length; i++) {
    buffer.writeInt16LE(int16Array[i], i * 2);
  }
  return buffer;
}

function bufferToInt16Array(buffer) {
  const arr = new Int16Array(buffer.length / 2);
  for (let i = 0; i < arr.length; i++) {
    arr[i] = buffer.readInt16LE(i * 2);
  }
  return arr;
}

// Twilio ka mu-law/8kHz chunk -> Gemini ke liye 16-bit PCM/16kHz base64
function twilioChunkToGeminiPcm16k(base64MulawPayload) {
  const pcm8k = mulawBase64ToPcm16(base64MulawPayload);
  const pcm16k = resamplePcm16(pcm8k, 8000, 16000);
  return int16ArrayToBuffer(pcm16k).toString("base64");
}

// Gemini ka 24kHz PCM base64 -> Twilio ke liye mu-law/8kHz base64
function geminiPcm24kToTwilioChunk(base64Pcm24k) {
  const buffer = Buffer.from(base64Pcm24k, "base64");
  const pcm24k = bufferToInt16Array(buffer);
  const pcm8k = resamplePcm16(pcm24k, 24000, 8000);
  return pcm16ToMulawBase64(pcm8k);
}

export { twilioChunkToGeminiPcm16k, geminiPcm24kToTwilioChunk };
