import { reportHasLosses, type NormalizeReport } from '../lib/store'

export function BackupImportChanges({ report, accepted, onChange }: {
  report: NormalizeReport; accepted: boolean; onChange: (accepted: boolean) => void
}) {
  const losses = reportHasLosses(report)
  if (!losses && !report.futureSessions) return null
  return (
    <div className="mt-3 rounded-control border border-accent/30 bg-accent-soft px-3.5 py-3 text-footnote leading-relaxed text-ink">
      <div className="font-semibold">Records to review</div>
      <ul className="mt-1 list-disc space-y-0.5 pl-5">
        {report.rejectedSessions.length ? (
          <li>
            {report.rejectedSessions.length} session
            {report.rejectedSessions.length === 1 ? '' : 's'} left out (
            {[...new Set(report.rejectedSessions.map((r) => r.reason))].join(', ')})
          </li>
        ) : null}
        {report.duplicateSessions ? (
          <li>
            {report.duplicateSessions} exact duplicate{' '}
            {report.duplicateSessions === 1 ? 'copy' : 'copies'} of a session left out — the
            session itself is kept once
          </li>
        ) : null}
        {report.conflictingSessions ? (
          <li>
            {report.conflictingSessions} session
            {report.conflictingSessions === 1 ? '' : 's'} sharing an id with different content
            set aside
          </li>
        ) : null}
        {report.droppedSets.map((d) => (
          <li key={d.reason}>
            {d.count} set{d.count === 1 ? '' : 's'} dropped ({d.reason})
          </li>
        ))}
        {report.repairedSets ? (
          <li>
            {report.repairedSets} set{report.repairedSets === 1 ? '' : 's'} kept as
            history with a field repaired — {report.repairedSets === 1 ? 'it' : 'they'} will not
            count toward unlocking
          </li>
        ) : null}
        {report.gymLosses.length ? (
          <li>
            {report.gymLosses.length} gym record
            {report.gymLosses.length === 1 ? '' : 's'} left out or repaired (
            {[...new Set(report.gymLosses)].slice(0, 4).join(', ')})
          </li>
        ) : null}
        {report.futureSessions ? (
          <li>
            {report.futureSessions} session
            {report.futureSessions === 1 ? ' is' : 's are'} dated in the future and will be
            ignored by goals and readiness until that date
          </li>
        ) : null}
      </ul>
      {losses ? (
        <label className="mt-2 flex items-start gap-2 text-footnote">
          <input
            type="checkbox"
            checked={accepted}
            onChange={(event) => onChange(event.target.checked)}
            className="mt-0.5 h-4 w-4 accent-[var(--t-accent)]"
          />
          I have reviewed these changes to my records.
        </label>
      ) : null}
    </div>
  )
}
