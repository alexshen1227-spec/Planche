import { useMemo, useState } from 'react'
import { locationEquipmentLabel } from '../../data/gym/catalog'
import { GYM_EXERCISE_BY_ID, type LocationEquipment } from '../../data/gym/exercises'
import type { GymDraft } from '../../lib/gym/draft'
import { adjustVisit, type VisitOptions } from '../../lib/gym/visitAdjustment'
import { Button, ToggleChip } from '../ds'

export function VisitAdjustment({ draft, options, onApply, onClose }: {
  draft: GymDraft
  options: VisitOptions
  onApply: (next: GymDraft) => void
  onClose: () => void
}) {
  const [time, setTime] = useState('')
  const [blocked, setBlocked] = useState<LocationEquipment[]>(() => [...(draft.unavailableEquipment ?? [])])
  const minutes = time.trim() === '' ? undefined : Number(time)
  const valid = minutes === undefined || Number.isInteger(minutes) && minutes >= 1 && minutes <= 180
  const changed = minutes !== undefined || blocked.length !== (draft.unavailableEquipment?.length ?? 0) ||
    blocked.some((id) => !draft.unavailableEquipment?.includes(id))
  const [openedAt] = useState(Date.now)
  const at = draft.rest ? Math.floor(Date.now() / 1000) * 1000 : openedAt
  const preview = useMemo(() => valid ? adjustVisit(draft, options, blocked, minutes, at) : undefined, [draft, options, blocked, minutes, at, valid])
  const pending = preview?.draft.items.flatMap((it) => {
    const count = it.sets.filter((s) => !s.warmup && !s.done).length
    return count ? [{ id: it.exerciseId, count }] : []
  }) ?? []
  const used = draft.items.filter((it) => !it.held && it.sets.some((s) => !s.done)).flatMap((it) =>
    GYM_EXERCISE_BY_ID[it.exerciseId].needs.flatMap((group) => group.filter((id) => group.length === 1 || options.location.equipment.includes(id))))
  const gear = [...new Set([...used, ...blocked])].filter((id) => id !== 'floor')
  const other = [...new Set(options.location.equipment)].filter((id) => id !== 'floor' && !gear.includes(id))
  const chip = (id: LocationEquipment) => <ToggleChip key={id} active={blocked.includes(id)}
    onClick={() => setBlocked((prev) => prev.includes(id) ? prev.filter((key) => key !== id) : [...prev, id])}>
    {locationEquipmentLabel(id)}
  </ToggleChip>
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-title3 font-semibold">Adjust remaining workout</h2>
        <p className="mt-1 text-footnote text-ink2">Change the time or equipment you have left. Your logged sets stay in this workout.</p>
      </div>
      <div>
        <label htmlFor="remaining-lift-minutes" className="text-body font-semibold">Minutes left</label>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input id="remaining-lift-minutes" type="number" inputMode="numeric" min={1} max={180} step={1} value={time}
            placeholder="Any" aria-invalid={!valid} onChange={(e) => setTime(e.target.value)}
            className="min-h-11 w-20 rounded-control border border-line bg-surface px-3 text-body tnum" />
          {[10, 15, 30].map((n) => <ToggleChip key={n} active={minutes === n} onClick={() => setTime(minutes === n ? '' : String(n))}>{n} min</ToggleChip>)}
        </div>
        {!valid && <p className="mt-1 text-footnote text-danger-text">Enter 1 to 180 whole minutes.</p>}
      </div>
      {(gear.length > 0 || other.length > 0) && <fieldset>
        <legend className="text-body font-semibold">Equipment unavailable this visit</legend>
        {!!draft.unavailableEquipment?.length && <p className="mt-1 text-caption text-ink2">When a station opens, clear it below to bring its remaining lifts back.</p>}
        <div className="mt-2 flex flex-wrap gap-2">{gear.map(chip)}</div>
        {other.length > 0 && <details className="mt-1">
          <summary className="min-h-11 cursor-pointer py-2 text-footnote font-semibold text-accent-text">Other equipment at {options.location.name}</summary>
          <div className="flex flex-wrap gap-2">{other.map(chip)}</div>
        </details>}
      </fieldset>}
      {changed && preview && <section aria-label="Revised workout" aria-live="polite" className="space-y-2 rounded-card bg-raised p-3">
        <h3 className="text-body font-semibold">{pending.length ? `Remaining work · about ${Math.ceil(preview.seconds / 60)} min` : 'No working sets fit'}</h3>
        {pending.length ? <ul className="space-y-1 text-footnote">{pending.map((row, i) => <li key={row.id + i}>
          {GYM_EXERCISE_BY_ID[row.id].name} · {row.count} {row.count === 1 ? 'set' : 'sets'}
        </li>)}</ul> : <p className="text-footnote text-ink2">You can allow more time, change equipment, or finish with the sets you already logged.</p>}
        {preview.changes.length > 0 && <ul className="space-y-1 border-t border-line pt-2 text-footnote text-ink2">
          {preview.changes.map((change, i) => {
            const name = GYM_EXERCISE_BY_ID[change.from].name
            const count = `${change.sets} ${change.sets === 1 ? 'set' : 'sets'}`
            const to = change.to && GYM_EXERCISE_BY_ID[change.to].name
            const line = change.restored ? `Return to ${to ?? name} for ${count}.` : change.held ? `Keep ${count} of ${name} for when its equipment is free.` :
              to ? `Swap ${name} for ${to}.` : `Leave out ${count} of ${name} today.`
            return <li key={i}>{line}</li>
          })}
        </ul>}
      </section>}
      <div className="flex flex-wrap gap-2">
        <Button disabled={!changed || !preview} onClick={() => preview && onApply(preview.draft)}>Apply to this workout</Button>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
      </div>
    </div>
  )
}
