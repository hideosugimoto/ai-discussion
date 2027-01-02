// 出典リンクの折りたたみ一覧。
export default function SourceList({ label, sources }) {
  if (!Array.isArray(sources) || sources.length === 0) return null;
  return (
    <details style={{ marginTop:10, fontSize:11, color:"var(--text3)" }}>
      <summary style={{ cursor:"pointer", color:"var(--text2)" }}>🔎 {label}（{sources.length}）</summary>
      <ol style={{ margin:"8px 0 0", paddingLeft:20, lineHeight:1.6 }}>
        {sources.map((s, idx) => (
          <li key={idx} style={{ overflowWrap:"anywhere" }}>
            <a href={s.url} target="_blank" rel="noopener noreferrer" style={{ color:"var(--accent-light)" }}>{s.title || s.url}</a>
          </li>
        ))}
      </ol>
    </details>
  );
}
