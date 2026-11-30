import type { OpenBackupWorkout } from '../lib/backupWorkouts'

export function OpenWorkoutList({ workouts }: { workouts: OpenBackupWorkout[] }) {
  return <ul className="mt-2 space-y-1 text-footnote text-ink">
    {workouts.map((w) => <li key={w.kind}><strong>{w.name}</strong> · {w.kind === 'gym' ? 'Gym' : 'Calisthenics'} · {w.sets} logged {w.sets === 1 ? 'set' : 'sets'}{w.pendingHold ? ' · Unlogged hold' : ''}</li>)}
  </ul>
}

export function ReplaceOpenWorkouts({ workouts, accepted, onChange }: { workouts: OpenBackupWorkout[]; accepted: boolean; onChange: (value: boolean) => void }) {
  if (!workouts.length) return null
  return <div className="mt-3 rounded-control border border-line bg-raised p-3">
    <p className="text-body font-semibold">Open workouts on this device</p>
    <OpenWorkoutList workouts={workouts} />
    <p className="mt-2 text-footnote text-ink2">Importing removes these open workouts, including their logged sets and remaining work. Cancel and save the workouts first to keep them.</p>
    <label className="mt-2 flex min-h-11 items-center gap-2 text-footnote font-semibold">
      <input type="checkbox" checked={accepted} onChange={(e) => onChange(e.target.checked)} className="h-4 w-4 shrink-0 accent-[var(--t-accent)]" />
      Replace these open workouts
    </label>
  </div>
}
