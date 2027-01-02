import { useCallback, useRef, useState } from "react";

// state と ref を同時に更新する。非同期処理（ラウンド完了 → 要約 → 保存）が、
// 再描画を待たずに必ず最新の値を読めるようにするため。
export default function useSyncedState(initial) {
  const [value, setValue] = useState(initial);
  const ref = useRef(value);
  const set = useCallback((next) => {
    ref.current = typeof next === "function" ? next(ref.current) : next;
    setValue(ref.current);
  }, []);
  return [value, set, ref];
}
