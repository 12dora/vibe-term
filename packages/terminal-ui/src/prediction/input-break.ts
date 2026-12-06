import { type Position, samePosition } from './cells';

/**
 * 打断 epoch 的输入（回车、方向键、粘贴）：记下它落笔前光标应在的位置。
 * 打断前的预测都已落定、光标又离开该位置，说明服务器已处理它，下一 epoch 的首字可直接显示；
 * 上一次打断未被处理就又打断时无法判定，下一 epoch 回到暂定。
 */
export class InputBreak {
  private at: Position | null = null;
  private epoch = -1;
  private unclear = false;

  note(at: Position | null, epoch: number): void {
    if (this.at) this.unclear = true;
    this.at = at;
    this.epoch = epoch;
  }

  /** hasPending(epoch)：该 epoch 及之前是否仍有未落定的预测 */
  settle(cursor: Position, hasPending: (epoch: number) => boolean): void {
    const at = this.at;
    if (!at || this.unclear || samePosition(at, cursor) || hasPending(this.epoch)) return;
    this.at = null;
  }

  /** 新 epoch 开始时取用：返回打断是否已被处理，并清空记录 */
  take(): boolean {
    const settled = this.at === null && !this.unclear;
    this.reset();
    return settled;
  }

  reset(): void {
    this.at = null;
    this.unclear = false;
  }
}
