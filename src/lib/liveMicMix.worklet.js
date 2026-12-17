// This declaration is local to the module assembled in liveMicMix.ts. Cloudflare's
// v1 worklet registers its processor here, leaving the worklet global untouched.
function registerProcessor(name, Denoiser) {
  globalThis.registerProcessor(name, class extends Denoiser {
    // v1 buffers a 10 ms frame and has three frames of lookahead. The last
    // input sample of a frame already produces its first output sample.
    dry = new Float32Array(4 * Math.round(sampleRate / 100) - 1);
    cursor = 0;

    process(inputs, outputs) {
      const running = super.process(inputs, outputs);
      if (!running) return false;
      const input = inputs[0]?.[0];
      const output = outputs[0][0];
      for (let i = 0; i < output.length; i++) {
        const original = this.dry[this.cursor];
        this.dry[this.cursor] = input?.[i] ?? 0;
        this.cursor = (this.cursor + 1) % this.dry.length;
        output[i] = 0.8 * output[i] + 0.2 * original;
      }
      return true;
    }
  });
}
