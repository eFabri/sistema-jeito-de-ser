import { AlertTriangle } from 'lucide-react'

// Alerta amarelo: a operação foi gravada, mas algo depois dela precisa de conferência
export default function AvisosAlerta({ avisos }: { avisos?: string[] | null }) {
  if (!avisos?.length) return null
  return (
    <div role="alert" style={{
      width: '100%', maxWidth: 560, boxSizing: 'border-box', padding: '14px 18px', borderRadius: 12,
      background: '#FFF6D6', border: '1px solid #E0B12E', color: '#6B4E00', fontSize: 13, lineHeight: 1.5, textAlign: 'left',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, marginBottom: 6 }}>
        <AlertTriangle size={15} strokeWidth={2} style={{ flexShrink: 0 }} /> Foi gravado, mas confira:
      </div>
      <ul style={{ margin: 0, paddingLeft: 20 }}>
        {avisos.map((a, i) => <li key={i}>{a}</li>)}
      </ul>
    </div>
  )
}
