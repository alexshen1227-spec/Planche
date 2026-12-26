import { useState, type ReactNode } from 'react'
import { BackupChanged, exportData, OpenWorkBeforeExport } from '../lib/exportImport'
import { BACKUP_RESUME_EVENT, type OpenBackupWorkout } from '../lib/backupWorkouts'
import { useStore } from '../lib/store'
import { pushToast } from '../lib/toast'
import { Button, Sheet } from './ds'
import { OpenWorkoutList } from './BackupWorkouts'

export function BackupButton({ children, className, logsOnly = false }: {
  children: ReactNode; className: string; logsOnly?: boolean
}) {
  const { getState, dispatch } = useStore()
  const [busy, setBusy] = useState(false)
  const [review, setReview] = useState<OpenBackupWorkout[] | null>(null)
  async function save(reviewed: OpenBackupWorkout[] = []) {
    if (busy) return
    setBusy(true)
    try {
      const at = Date.now()
      const state = getState()
      const omitted = await exportData(logsOnly || reviewed.length ? state : { ...state, lastBackupAt: at }, logsOnly, reviewed, getState)
      if (!logsOnly && !omitted) dispatch({ type: 'STAMP_BACKUP', at })
      setReview(null)
      pushToast(omitted ? 'Download started. Your open workouts are still on this device.' : 'Backup download started.', 'success')
    } catch (error) {
      if (error instanceof OpenWorkBeforeExport) setReview(error.workouts)
      else pushToast(error instanceof BackupChanged ? error.message : logsOnly ? 'The download could not start. Try exporting again.' :
        'The full backup could not be created. To save your training history now, choose Training data only in Settings.', 'danger')
    } finally {
      setBusy(false)
    }
  }
  return <><button type="button" className={className} onClick={() => void save()} disabled={busy} aria-busy={busy}>
    {busy ? 'Preparing backup…' : children}
  </button>
  <Sheet open={Boolean(review)} onClose={() => { if (!busy) setReview(null) }} title="Save open workouts before backing up">
    {review && <div>
      <p className="text-body text-ink2">These workouts are still in progress. To include their sets, open each workout and save it, then download a fresh backup. You can finish early and save what you did.</p>
      <OpenWorkoutList workouts={review} />
      <div className="mt-4 space-y-2">
        {review.filter((w) => w.resumable).map((w) => <Button key={w.kind} full disabled={busy} onClick={() => {
          setReview(null)
          const request = new CustomEvent(BACKUP_RESUME_EVENT, { detail: { kind: w.kind, id: w.id }, cancelable: true })
          if (window.dispatchEvent(request)) pushToast('Return to your workout to finish and save it, then download your backup.', 'info')
        }}>{w.kind === 'quickSkill' ? 'Open calisthenics quick log' : w.kind === 'gym' ? 'Open gym workout' : 'Open calisthenics workout'}</Button>)}
        <Button variant="secondary" full disabled={busy} onClick={() => void save(review)}>Download without open workouts</Button>
        <Button variant="ghost" full disabled={busy} onClick={() => setReview(null)}>Cancel</Button>
      </div>
    </div>}
  </Sheet></>
}
