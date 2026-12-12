/*
 * T-605 第1段の入口。AudioWorklet の render thread では PCM を等間隔で切り出して渡すだけで、
 * NSDF も 4096 点 FFT も音名判定も行わない。重い処理は Worker 側の共有 processor が持つ。
 *
 * attack 判定そのものを worklet に置かないのは、実装を二重に持たないため。
 * 立ち上がり判定は pitch-engine.js の createAttackDetector が唯一の実装であり、
 * ライブと録音リプレイで同じ attack sample index になることをテストで固定している。
 * この worklet は「いつ・どの絶対 sample index の PCM を渡したか」だけに責任を持つ。
 *
 * PCM は可能なら Worker への直行 MessagePort へ流す。メインスレッドを経由しないので、
 * 描画が重いフレームでも attack の到着が遅れない。port を渡せない環境では
 * 自分の port へ落として、メインスレッド経由の中継に切り替える。
 */

class OnkanOnsetProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const processorOptions = (options && options.processorOptions) || {};
    // 既定は 1 render quantum。ここを大きくすると attack がその分だけ遅れる。
    this.blockSamples = Math.max(1, processorOptions.blockSamples | 0) || 128;
    this.buffer = new Float32Array(this.blockSamples);
    this.fill = 0;
    this.total = 0;
    this.sink = null;
    this.stopped = false;

    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (data.type === "sink" && event.ports && event.ports[0]) {
        this.sink = event.ports[0];
        this.sink.start && this.sink.start();
      } else if (data.type === "stop") {
        this.stopped = true;
      }
    };
  }

  send(message, transfer) {
    const target = this.sink || this.port;
    target.postMessage(message, transfer);
  }

  process(inputs) {
    if (this.stopped) return false;
    const input = inputs[0];
    const channel = input && input[0];
    if (!channel || !channel.length) return true;

    for (let i = 0; i < channel.length; i += 1) {
      this.buffer[this.fill] = channel[i];
      this.fill += 1;
      this.total += 1;
      if (this.fill === this.blockSamples) {
        const block = this.buffer.slice(0);
        this.fill = 0;
        this.send({
          type: "pcm",
          startSampleIndex: this.total - this.blockSamples,
          samples: block.buffer
        }, [block.buffer]);
      }
    }
    return true;
  }
}

registerProcessor("onkan-onset", OnkanOnsetProcessor);
