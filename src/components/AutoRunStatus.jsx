// おまかせ実行の進み具合と、途中で止めた理由。
export default function AutoRunStatus({ status }) {
  if (!status) return null;
  const color = status.halted ? "var(--warning)" : "var(--accent-light)";
  const border = status.halted ? "var(--warning-bd)" : "var(--accent-bd)";
  const background = status.halted ? "var(--warning-bg)" : "var(--accent-bg)";
  return (
    <div role="status" style={{ marginBottom:16, padding:"8px 14px", background, border:`1px solid ${border}`, borderRadius:10, color, fontSize:12.5, fontWeight:600, lineHeight:1.6 }}>
      {status.halted ? "⚠ " : "🏁 おまかせ実行中: "}{status.message}
    </div>
  );
}
