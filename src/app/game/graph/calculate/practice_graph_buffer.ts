/** 긴 연주에서도 지난 원표본을 해제하는 집계용 순환 버퍼. */

/** 앞에서 제거하고 뒤에 추가하는 작은 시간 창의 저장소. */
export class PracticeGraphBuffer<T> {
  private items: (T | undefined)[] = new Array(32);
  private head = 0;
  private size = 0;

  /** 보관 개수를 읽는다. - 인수 : 없음. - 반환값 : 현재 원소 수. */
  get length(): number { return this.size; }

  /**
   * 논리 위치의 값을 읽는다.
   * - 인수 : index : 0부터 시작하는 위치
   * - 반환값 : 값 또는 범위 밖의 undefined
   */
  at(index: number): T | undefined {
    if (index < 0 || index >= this.size) return undefined;
    return this.items[(this.head + index) % this.items.length];
  }

  /**
   * 뒤에 값을 추가하며 필요할 때만 저장 용량을 늘린다.
   * - 인수 : value : 보관할 값
   * - 반환값 : 없음
   */
  push(value: T): void {
    if (this.size === this.items.length) {
      const expanded: (T | undefined)[] = new Array(this.items.length * 2);
      for (let index = 0; index < this.size; index += 1) expanded[index] = this.at(index);
      this.items = expanded;
      this.head = 0;
    }
    this.items[(this.head + this.size) % this.items.length] = value;
    this.size += 1;
  }

  /** 앞의 참조를 해제한다. - 인수 : 없음. - 반환값 : 제거한 값 또는 undefined. */
  shift(): T | undefined {
    if (this.size === 0) return undefined;
    const value = this.items[this.head];
    this.items[this.head] = undefined;
    this.head = (this.head + 1) % this.items.length;
    this.size -= 1;
    return value;
  }

  /** 모든 참조와 확장된 저장 용량을 해제한다. - 인수 : 없음. - 반환값 : 없음. */
  clear(): void {
    this.items = new Array(32);
    this.head = 0;
    this.size = 0;
  }
}
