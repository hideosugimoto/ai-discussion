import MessageBubble from "./MessageBubble";
import { isIncomplete } from "../lib/transcript";

export default function RoundSection({ round, roundNum, isLatest, personas, summary, onRetry }) {
  const incompleteCount = round.messages.filter((m) => !m.loading && isIncomplete(m)).length;
  return (
    <div className="round-section" style={{ marginBottom:28 }}>
      <div style={{ display:"flex", alignItems:"center", gap:12, marginBottom:16 }}>
        <div style={{ fontFamily:"monospace", fontSize:11, letterSpacing:"0.2em", color:"var(--text3)", textTransform:"uppercase" }}>Round {roundNum}</div>
        <div style={{ flex:1, height:1, background:"var(--border)" }} />
        {round.userIntervention && (
          <div style={{ fontSize:11, color:"var(--accent-light)", fontStyle:"italic" }}>💬 {round.userIntervention}</div>
        )}
      </div>
      <div className="round-messages">
        {round.messages.map((msg) => <MessageBubble key={msg.modelId} msg={msg} isNew={isLatest} persona={personas?.[msg.modelId]} stance={summary?.stances?.[msg.modelId]} onRetry={onRetry ? () => onRetry([msg.modelId]) : undefined} />)}
      </div>
      {onRetry && incompleteCount >= 2 && (
        <div style={{ textAlign:"center", marginTop:12 }}>
          <button onClick={() => onRetry()} title="停止・失敗した発言だけをもう一度生成します"
            style={{ minHeight:44, padding:"8px 20px", background:"var(--accent-bg)", border:"1px solid var(--accent-bd)", borderRadius:22, color:"var(--accent-light)", cursor:"pointer", fontSize:13, fontWeight:600 }}>
            🔁 未完了の{incompleteCount}件をまとめて再試行
          </button>
        </div>
      )}
      {Array.isArray(round.searchSources) && round.searchSources.length > 0 && (
        <details style={{ marginTop:10, fontSize:11, color:"var(--text3)" }}>
          <summary style={{ cursor:"pointer", color:"var(--text2)" }}>
            🔎 このラウンドで3AIに渡した出典（{round.searchSources.length}）
          </summary>
          <ol style={{ margin:"8px 0 0", paddingLeft:20, lineHeight:1.6 }}>
            {round.searchSources.map((s, idx) => (
              <li key={idx}>
                <a href={s.url} target="_blank" rel="noopener noreferrer" style={{ color:"var(--accent-light)" }}>
                  {s.title || s.url}
                </a>
              </li>
            ))}
          </ol>
        </details>
      )}
    </div>
  );
}
