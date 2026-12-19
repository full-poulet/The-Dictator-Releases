// Batch the AudioContext's resampled mono input for the recorder and its 10 Hz meter.
class DictationInput extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(1600);
    this.used = 0;
    this.paused = false;
    this.port.onmessage = ({ data }) => {
      // Keep the unfinished block. The next sample after Resume goes right beside it.
      if (data === "pause") this.paused = true;
      if (data === "resume") this.paused = false;
      if (data !== "flush") return;
      if (this.used) this.port.postMessage(this.block.slice(0, this.used));
      this.block = null;
      this.port.postMessage(null);
    };
  }

  process(inputs) {
    if (!this.block) return false;
    const channel = inputs[0][0];
    if (this.paused || !channel) return true;
    for (let i = 0; i < channel.length; i++) {
      this.block[this.used++] = channel[i];
      if (this.used === this.block.length) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(1600);
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor("dictation-input", DictationInput);
