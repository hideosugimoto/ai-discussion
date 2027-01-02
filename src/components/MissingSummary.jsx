import { missingSummaryText } from "../lib/summaryStatus";

// サマリーが無い理由と、後から作るためのボタン。
export default function MissingSummary({ status, roundNum, onCreate }) {
  return (
    <div style={{ display:"flex", alignItems:"center", gap:10, flexWrap:"wrap", padding:"10px 14px", marginTop:8, marginBottom:8, background:"var(--surface)", border:"1px dashed var(--border)", borderRadius:10 }}>
      <span style={{ fontSize:12, color:status === "failed" ? "var(--error)" : "var(--text2)" }}>
        {status === "failed" ? "⚠" : "📊"} {missingSummaryText(status)}
      </span>
      <button onClick={onCreate} aria-label={`Round ${roundNum}のサマリーを作成`}
        style={{ minHeight:36, padding:"6px 14px", background:"none", border:"1px solid var(--accent)", borderRadius:18, color:"var(--text)", cursor:"pointer", fontSize:12, fontWeight:600 }}>
        {status === "failed" ? "🔁 作り直す" : "サマリーを作成"}
      </button>
    </div>
  );
}
