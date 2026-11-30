import { Button } from '../components/ds'
import { useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import type { AppState, EquipmentId, Settings as SettingsShape, Tab, TrainingSurface } from '../types'
import {
  clearQuarantine,
  eraseRecoveryCopies,
  normalizeStateWithReport,
  quarantinedData,
  rebuildDerivedState,
  reportHasLosses,
  useStore,
  type NormalizeReport,
} from '../lib/store'
import { STEP_BY_ID } from '../data/progressions'
import { missingKit, SKILL_LIST, SKILLS } from '../data/skills'
import { activeSkills, stepOfSkill } from '../lib/skills'
import { AddSkill } from '../components/AddSkill'
import { APP_NAME } from '../data/app'
import { defaultSurface, EQUIPMENT_OPTIONS, kitNeedsPhrase, TRAINING_SURFACES } from '../data/equipment'
import { BACKUP_ACCEPT, dataOnDevice, exportCsv, readImportFile, restoreTrainingBackup, validateImport } from '../lib/exportImport'
import { BackupButton } from '../components/BackupButton'
import { ReplaceOpenWorkouts } from '../components/BackupWorkouts'
import { openBackupWorkouts, sameOpenWorkouts, type OpenBackupWorkout } from '../lib/backupWorkouts'
import { requestPersistence, storageInfo, type StorageInfo } from '../lib/persist'
import { INSTALL_STEPS, installState } from '../lib/install'
import { listClips, clearAllClips, CLIP_RETENTION_DAYS, type BackupClip } from '../lib/clips'
import {
  clearAllProblemReports,
  exportProblemReports,
  listProblemReports,
} from '../lib/problemReports'
import { downloadPoseModel, POSE_DOWNLOAD_HOSTS, poseModelReady, verifyOfflineReady } from '../lib/poseBackend'
import { fmtDate } from '../lib/time'
import { fmtWeight } from '../lib/units'
import { MeasurePrompt, lastOf } from '../components/MeasurePrompt'
import { JointReports } from '../components/JointReports'
import { buildSampleState } from '../data/sample'
import { pushToast } from '../lib/toast'
import { sfx } from '../lib/audio'
import { deviceCheckAdvice, readDeviceCheck } from '../lib/deviceCheck'
import { DeviceCheck } from '../components/DeviceCheck'
import { WalkBackCalibrator } from '../components/WalkBackCalibrator'
import { LockoutCalibrator } from '../components/LockoutCalibrator'
import { PROGRESSION_STOP_LATENCY_SEC } from '../lib/sessionTiming'
import { Icon } from '../components/Icon'
import { Modal, SectionTitle } from '../components/ui'

/**
 * One setting: a label (with optional hint) and its control.
 *
 * `stack` puts the control on its own full-width line under the label instead
 * of beside it. Controls that are genuinely wide — a wrapping set of chips, an
 * input next to a button — could not fit alongside a hint at any realistic
 * width, so the flex row wrapped them into a ragged, right-aligned block that
 * read as a layout bug (the equipment row alone was more than twice the height
 * of its neighbours). Stacking makes the same content deliberate and legible.
 */
function Row({
  label,
  hint,
  children,
  stack,
}: {
  label: string
  hint?: string
  children: React.ReactNode
  stack?: boolean
}) {
  return (
    <div className="border-b border-line py-3 last:border-b-0">
      <div className={stack ? undefined : 'flex flex-wrap items-center justify-between gap-3'}>
        {/* flex-1 lets the hint reflow instead of shoving the control onto its
            own ragged line: controls then stay in one right-hand column down
            the whole page, which is what makes the list read as a list. */}
        <div className={stack ? 'min-w-0' : 'min-w-0 flex-1 basis-[14rem]'}>
          <div className="text-body font-medium text-ink">{label}</div>
          {hint ? <div className="mt-0.5 max-w-md text-footnote text-ink2">{hint}</div> : null}
        </div>
        {stack ? null : <div className="flex max-w-full flex-wrap items-center gap-2">{children}</div>}
      </div>
      {stack ? <div className="mt-2.5 flex flex-wrap items-center gap-2">{children}</div> : null}
    </div>
  )
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label?: string }) {
  return (
    <button
      role="switch"
      aria-checked={on}
      aria-label={label}
      onClick={() => onChange(!on)}
      className="flex h-11 w-14 items-center justify-center"
    >
      <span className={`relative block h-7 w-12 rounded-full transition ${on ? 'bg-accent' : 'bg-line-strong'}`}>
        <span
          className={`absolute top-1 h-5 w-5 rounded-full bg-white shadow transition-all ${on ? 'left-6' : 'left-1'}`}
        />
      </span>
    </button>
  )
}

function Stepper({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  format,
}: {
  label: string
  value: number
  onChange: (v: number) => void
  min: number
  max: number
  step?: number
  format?: (v: number) => string
}) {
  return (
    <div className="flex items-center gap-1">
      <button
        onClick={() => onChange(Math.max(min, value - step))}
        aria-label={`Decrease ${label}`}
        disabled={value <= min}
        className="grid h-11 w-11 place-items-center rounded-control border border-line bg-raised text-ink2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
      >
        <Icon name="minus" size={14} />
      </button>
      <div className="w-16 text-center text-body font-semibold text-ink tnum">{format ? format(value) : value}</div>
      <button
        onClick={() => onChange(Math.min(max, value + step))}
        aria-label={`Increase ${label}`}
        disabled={value >= max}
        className="grid h-11 w-11 place-items-center rounded-control border border-line bg-raised text-ink2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-35"
      >
        <Icon name="plus" size={14} />
      </button>
    </div>
  )
}

/**
 * Measures how long it takes to actually hit the button. Five trials, median
 * taken — one slow tap should not define the correction.
 */
function LatencyCalibrator({ onDone }: { onDone: (sec: number) => void }) {
  const TRIALS = 5
  const [stage, setStage] = useState<'idle' | 'waiting' | 'go' | 'done'>('idle')
  const [times, setTimes] = useState<number[]>([])
  // Most people put the phone down to hold a planche, so assume that.
  const [reachAdd, setReachAdd] = useState(true)
  const goAtRef = useRef(0)
  const timerRef = useRef<number | undefined>(undefined)

  const schedule = () => {
    setStage('waiting')
    window.clearTimeout(timerRef.current)
    timerRef.current = window.setTimeout(
      () => {
        goAtRef.current = Date.now()
        setStage('go')
      },
      1200 + Math.random() * 1800,
    )
  }

  useEffect(() => () => window.clearTimeout(timerRef.current), [])

  const tap = () => {
    if (stage === 'idle') return schedule()
    if (stage === 'waiting') {
      // Jumped the gun — just re-arm rather than recording a bogus 0.
      schedule()
      return
    }
    if (stage === 'go') {
      const ms = Date.now() - goAtRef.current
      const next = [...times, ms]
      setTimes(next)
      if (next.length >= TRIALS) setStage('done')
      else schedule()
    }
  }

  const sorted = [...times].sort((a, b) => a - b)
  const medianMs = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0
  // Floor at 0.2s: nobody registers a deliberate stop faster than that, so a
  // freak measurement should not zero out the correction entirely.
  const suggested = Math.min(5, Math.max(0.2, Math.round((medianMs / 1000 + (reachAdd ? 1.6 : 0)) * 10) / 10))

  return (
    <div className="p-6">
      <div className="pr-10">
        <h2 className="font-display text-[20px] font-bold text-ink">Calibrate your reaction</h2>
        <p className="mt-1 text-footnote leading-relaxed text-ink2">
          Tap the panel the instant it turns orange. Five times — the middle result is used, so one slow tap will not
          skew it.
        </p>
      </div>

      <button
        onClick={tap}
        className={`mt-4 grid h-44 w-full place-items-center rounded-inner border-2 text-center transition ${
          stage === 'go'
            ? 'border-transparent bg-accent text-on-accent'
            : stage === 'waiting'
              ? 'border-line bg-raised text-ink2'
              : 'border-line bg-raised text-ink'
        }`}
              >
        <span className="font-display text-title2 font-semibold">
          {stage === 'idle'
            ? 'Tap to begin'
            : stage === 'waiting'
              ? 'Wait for it…'
              : stage === 'go'
                ? 'TAP NOW'
                : `Median ${(medianMs / 1000).toFixed(2)}s`}
        </span>
      </button>

      <div className="mt-2 flex justify-center gap-1.5">
        {Array.from({ length: TRIALS }, (_, i) => (
          <span key={i} className={`h-1.5 w-8 rounded-full ${i < times.length ? 'bg-accent' : 'bg-line'}`} />
        ))}
      </div>

      {stage === 'done' ? (
        <div className="mt-4">
          <label className="flex cursor-pointer items-start gap-2.5 rounded-control border border-line bg-raised p-3">
            <input
              type="checkbox"
              checked={reachAdd}
              onChange={(e) => setReachAdd(e.target.checked)}
              className="mt-0.5 h-4 w-4 accent-[var(--t-accent)]"
            />
            <span className="text-footnote leading-relaxed text-ink2">
              My phone is propped up to film, so I have to come out of the position and walk to it
              <span className="text-ink3"> (adds 1.6s)</span>
            </span>
          </label>
          <Button size="lg"
            onClick={() => onDone(suggested)}
            className="mt-3 w-full "
          >
            Use {suggested.toFixed(1)}s
          </Button>
        </div>
      ) : (
        <p className="mt-3 text-center text-footnote text-ink3">
          This measures pure tap speed. If you have to move to reach the phone, the real delay is larger.
        </p>
      )}
    </div>
  )
}


export function Settings({ go }: { go: (t: Tab) => void }) {
  const { state, dispatch, getState } = useStore()
  const s = state.settings
  const fileRef = useRef<HTMLInputElement | null>(null)
  const [confirmReset, setConfirmReset] = useState(false)
  const [confirmDeleteReports, setConfirmDeleteReports] = useState(false)
  const [pendingImport, setPendingImport] = useState<{
    state: AppState
    report: NormalizeReport
    clips: BackupClip[]
    openWorkouts: OpenBackupWorkout[]
    epoch: AppState['epoch']
    /** The dataset revision the file was reviewed against. */
    stagedRev: number
  } | null>(null)
  const [importBusy, setImportBusy] = useState(false)
  const [readingImport, setReadingImport] = useState(false)
  const [acceptLosses, setAcceptLosses] = useState(false)
  const [replaceOpen, setReplaceOpen] = useState(false)
  const [resetBusy, setResetBusy] = useState(false)
  const [quarantine, setQuarantine] = useState(() => quarantinedData())
  const [confirmSample, setConfirmSample] = useState(false)
  const [name, setName] = useState(state.name)
  const [injuryNote, setInjuryNote] = useState(state.profile.injuryNote ?? '')
  const [birthYear, setBirthYear] = useState(state.profile.birthYear?.toString() ?? '')
  const [storage, setStorage] = useState<StorageInfo | null>(null)
  const installed = installState()
  const [calibrating, setCalibrating] = useState(false)
  const [measuringWalk, setMeasuringWalk] = useState(false)
  const [calibratingLockout, setCalibratingLockout] = useState(false)
  const [checkingDevice, setCheckingDevice] = useState(false)
  const [lastCheck, setLastCheck] = useState(() => readDeviceCheck())
  const [loggingWeight, setLoggingWeight] = useState(false)
  const lastWeight = lastOf(state, 'weightKg')
  const [clipCount, setClipCount] = useState(0)
  const [clipBytes, setClipBytes] = useState(0)
  const [reportCount, setReportCount] = useState(0)
  const [reportBytes, setReportBytes] = useState(0)
  const [exportingReports, setExportingReports] = useState(false)
  const [modelState, setModelState] = useState<'idle' | 'loading' | 'ready' | 'error'>(() =>
    poseModelReady() ? 'ready' : 'idle',
  )
  /**
   * Whether the checker's files are actually cached right now. The ready flag
   * only remembers a past download — browsers evict storage — so offline use
   * is promised only when the files are confirmed present.
   */
  const [offline, setOffline] = useState<'ready' | 'missing' | 'unknown' | 'checking'>('checking')
  useEffect(() => {
    let live = true
    void verifyOfflineReady().then((result) => {
      if (live) setOffline(result)
    })
    return () => {
      live = false
    }
  }, [modelState])

  useEffect(() => {
    void listClips().then((c) => {
      setClipCount(c.length)
      setClipBytes(c.reduce((t, x) => t + x.bytes, 0))
    })
  }, [state.epoch])

  useEffect(() => {
    void listProblemReports().then((reports) => {
      setReportCount(reports.length)
      setReportBytes(reports.reduce((total, report) => total + report.videoBytes, 0))
    })
  }, [])

  useEffect(() => {
    void storageInfo().then(setStorage)
  }, [])

  // Keep the field in step with imports, sample data and resets — otherwise
  // pressing Save afterwards would write back a stale name.
  useEffect(() => {
    setName(state.name)
    setInjuryNote(state.profile.injuryNote ?? '')
    setBirthYear(state.profile.birthYear?.toString() ?? '')
  }, [state.name, state.profile.injuryNote, state.profile.birthYear])

  const set = (patch: Partial<SettingsShape>) => dispatch({ type: 'SET_SETTINGS', patch })
  // The skills trained, in priority order — the first leads every session.
  const skillOrder = activeSkills(state)
  const [addingSkill, setAddingSkill] = useState(false)
  const moveSkill = (index: number, by: -1 | 1) => {
    const to = index + by
    if (to < 0 || to >= skillOrder.length) return
    const next = [...skillOrder]
    ;[next[index], next[to]] = [next[to], next[index]]
    dispatch({ type: 'SET_SKILLS', skills: next })
  }
  const toggleEquipment = (id: EquipmentId) => {
    const selected = state.profile.equipment.includes(id)
    const changed = selected ? state.profile.equipment.filter((item) => item !== id) : [...state.profile.equipment, id]
    const equipment: EquipmentId[] = changed.length ? changed : ['floor']
    dispatch({
      type: 'SET_PROFILE',
      patch: {
        equipment,
        preferredSurface: defaultSurface(equipment, state.profile.preferredSurface),
      },
    })
  }

  const stageImport = async (file: File) => {
    setReadingImport(true)
    try {
      const { raw, clips } = await readImportFile(file)
      validateImport(raw)
      // Everything the file would lose is counted and shown — a matching
      // session count used to hide sets that were silently dropped.
      const { state: normalized, report } = normalizeStateWithReport(raw)
      setAcceptLosses(false)
      setReplaceOpen(false)
      const here = getState()
      setPendingImport({
        state: rebuildDerivedState(normalized),
        report,
        clips,
        openWorkouts: openBackupWorkouts(here),
        epoch: here.epoch,
        stagedRev: here.rev ?? 0,
      })
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Import failed.', 'danger')
    } finally {
      setReadingImport(false)
    }
  }

  /**
   * Replace the data as one transaction.
   *
   * The dialog stays open and owns the operation until it finishes. The file
   * was reviewed against a specific revision of the data; if anything was
   * saved since (here, or in another tab), the replacement is refused rather
   * than silently erasing that newer work — checked before anything is
   * touched, and again by the store at the moment of commit.
   */
  const applyImport = async () => {
    const staged = pendingImport
    if (!staged || importBusy || (staged.openWorkouts.length && !replaceOpen)) return
    setImportBusy(true)
    try {
      const before = getState()
      if ((before.rev ?? 0) !== staged.stagedRev || before.epoch !== staged.epoch || !sameOpenWorkouts(staged.openWorkouts, openBackupWorkouts(before))) {
        setPendingImport(null)
        pushToast(
          'Something was saved after you picked the file, so nothing was imported. Pick the file again to review it against what is here now.',
          'danger',
          8000,
        )
        return
      }
      const restored = await restoreTrainingBackup(staged.state, staged.clips, (state) => {
        if (getState().epoch !== before.epoch) return false
        flushSync(() => dispatch({ type: 'IMPORT_REPLACE', state, expectedRev: staged.stagedRev }))
        return getState().epoch !== before.epoch
      }, { reviewed: staged.openWorkouts, getState })
      if (!restored) {
        setPendingImport(null)
        pushToast('Newer data arrived while importing, so nothing was replaced. Try the import again.', 'danger', 8000)
        return
      }
      setPendingImport(null)
      pushToast('Training data imported.', 'success')
    } catch (err) {
      pushToast(err instanceof Error ? err.message : 'Import failed.', 'danger')
    } finally {
      setImportBusy(false)
    }
  }

  /**
   * Erase everything the confirmation promises, in an order a stale tab cannot
   * undo: the dataset is retired first, then every copy is erased, and any
   * copy that could not be erased is named rather than hidden.
   */
  const resetEverything = async () => {
    if (resetBusy) return
    setResetBusy(true)
    try {
      dispatch({ type: 'RESET' })
      const [clipsCleared, reportsCleared, recovery] = await Promise.all([
        clearAllClips(),
        clearAllProblemReports(),
        eraseRecoveryCopies(),
      ])
      const left = [
        ...(clipsCleared ? [] : ['form clips']),
        ...(reportsCleared ? [] : ['problem reports']),
        ...recovery.failed,
      ]
      if (clipsCleared) {
        setClipCount(0)
        setClipBytes(0)
      }
      if (reportsCleared) {
        setReportCount(0)
        setReportBytes(0)
      }
      setQuarantine(quarantinedData())
      setConfirmReset(false)
      if (left.length) {
        pushToast(
          `Training data was reset, but these could not be erased: ${left.join(', ')}. Reset again to retry.`,
          'danger',
          9000,
        )
      } else {
        pushToast('Everything reset. Fresh start!', 'info')
      }
    } finally {
      setResetBusy(false)
    }
  }

  return (
    <div className="animate-rise max-w-2xl">
      <h1 className="font-display text-title1 font-bold text-ink">Settings</h1>
      <p className="mt-0.5 text-body text-ink2">Make it yours.</p>

      <SectionTitle>Profile</SectionTitle>
      <div className="rounded-card border border-line bg-surface px-4">
        <Row label="Name" hint="Used for the dashboard greeting.">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Athlete"
            aria-label="Athlete name"
            className="w-40 min-h-11 rounded-control border border-line bg-raised px-3 text-body text-ink outline-none focus:border-accent"
          />
          <button
            onClick={() => {
              dispatch({ type: 'SET_NAME', name: name.trim() })
              pushToast('Saved.', 'success')
            }}
            aria-label="Save athlete name"
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            Save
          </button>
        </Row>
        <Row
          label="Skills"
          hint="The order is the priority: the first leads every session and the rest rotate in behind it. Dropping a skill keeps its progress — it comes back where you left it. Steps and goals are changed on the Path tab."
          stack
        >
          {/* The list takes the row's width and no more. Left to size itself it
              grew to its longest line — "Waiting for a pull-up bar or gymnastic
              rings" — and on a phone that pushed the last button, and the page
              with it, past the right edge. */}
          <ol className="w-full min-w-0 max-w-md space-y-2">
            {skillOrder.map((skill, index) => {
              const def = SKILLS[skill]
              const step = STEP_BY_ID[stepOfSkill(state, skill)]
              const waiting = missingKit(skill, state.profile.equipment, step.id)
              return (
                // The controls drop under the text when the two cannot share a
                // line, so the name and what the skill is waiting for are read
                // in full instead of being cut to fit beside three buttons.
                <li
                  key={skill}
                  className="flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-control border border-line bg-raised px-3 py-2"
                >
                  {/* Number and text stay together; only the controls wrap. */}
                  <div className="flex min-w-0 flex-1 basis-56 items-center gap-2">
                    <span className="grid h-6 w-6 shrink-0 place-items-center rounded-full bg-surface text-caption font-bold text-ink2 tnum">
                      {index + 1}
                    </span>
                    <div className="min-w-0">
                      <div className="text-footnote font-semibold text-ink">
                        {def.name}
                        {index === 0 ? <span className="ml-1.5 text-caption font-medium text-accent-text">main</span> : null}
                      </div>
                      <div className="text-caption leading-snug text-ink3">
                        {waiting.length ? `Waiting for ${kitNeedsPhrase(waiting)}` : `On ${step.name}`}
                      </div>
                    </div>
                  </div>
                  <div className="ml-auto flex shrink-0 gap-2">
                    <button
                      onClick={() => moveSkill(index, -1)}
                      disabled={index === 0}
                      aria-label={`Move ${def.name} up`}
                      className="grid h-11 w-11 shrink-0 place-items-center rounded-lg border border-line bg-surface text-ink2 hover:text-ink disabled:opacity-30"
                    >
                      <Icon name="chevronR" size={14} className="-rotate-90" />
                    </button>
                    <button
                      onClick={() => moveSkill(index, 1)}
                      disabled={index === skillOrder.length - 1}
                      aria-label={`Move ${def.name} down`}
                      className="grid h-11 w-11 shrink-0 place-items-center rounded-lg border border-line bg-surface text-ink2 hover:text-ink disabled:opacity-30"
                    >
                      <Icon name="chevronR" size={14} className="rotate-90" />
                    </button>
                    <button
                      onClick={() => {
                        dispatch({ type: 'SET_SKILLS', skills: skillOrder.filter((id) => id !== skill) })
                        pushToast(`${def.name} is off your list. Its progress is kept.`, 'success', 5000)
                      }}
                      disabled={skillOrder.length === 1}
                      aria-label={`Stop training ${def.name}`}
                      title={skillOrder.length === 1 ? 'At least one skill stays on the list' : undefined}
                      className="grid h-11 w-11 shrink-0 place-items-center rounded-lg border border-line bg-surface text-ink2 hover:text-ink disabled:opacity-30"
                    >
                      <Icon name="x" size={14} />
                    </button>
                  </div>
                </li>
              )
            })}
          </ol>
          {skillOrder.length < SKILL_LIST.length ? (
            <button
              onClick={() => setAddingSkill(true)}
              className="mt-2 inline-flex min-h-11 items-center gap-1.5 rounded-control border border-dashed border-line-strong min-h-11 px-4 text-footnote font-semibold text-ink2 hover:text-ink"
            >
              <Icon name="plus" size={14} /> Add a skill
            </button>
          ) : null}
        </Row>
        <Row label="Weekly session goal" hint="Drives the streak. Coaching sources mostly land on three a week for straight-arm work; with total work equal, frequency makes little measured difference — pick what you will keep.">
          <Stepper
            label="weekly session goal"
            value={s.weeklyGoal}
            onChange={(v) => set({ weeklyGoal: v })}
            min={1}
            max={7}
          />
        </Row>
        <Row
          label="Equipment"
          hint="Update this whenever your setup changes; it affects exercise choices and the coach's advice."
          stack
        >
          <div className="flex flex-wrap gap-1.5">
            {EQUIPMENT_OPTIONS.map((item) => {
              const selected = state.profile.equipment.includes(item.id)
              return (
                <button
                  key={item.id}
                  onClick={() => toggleEquipment(item.id)}
                  title={item.hint}
                  aria-pressed={selected}
                  className={`rounded-full border min-h-11 px-4 text-footnote font-medium transition ${
                    selected
                      ? 'border-transparent bg-accent text-on-accent'
                      : 'border-line bg-raised text-ink2 hover:text-ink'
                  }`}
                >
                  {item.label}
                </button>
              )
            })}
          </div>
        </Row>
        <Row
          label="Default surface"
          hint="For holds done on the hands — the planche line and the 90° hold. Sets and records are tagged per surface; you can still switch it during a session."
        >
          <div className="flex overflow-hidden rounded-control border border-line">
            {TRAINING_SURFACES.map((item) => {
              const disabled = item.id === 'parallettes' && !state.profile.equipment.includes('parallettes')
              const selected = defaultSurface(state.profile.equipment, state.profile.preferredSurface) === item.id
              return (
                <button
                  key={item.id}
                  onClick={() =>
                    dispatch({ type: 'SET_PROFILE', patch: { preferredSurface: item.id as TrainingSurface } })
                  }
                  disabled={disabled}
                  aria-pressed={selected}
                  className={`min-h-11 px-4 text-footnote font-medium transition disabled:cursor-not-allowed disabled:opacity-35 ${
                    selected ? 'bg-accent text-on-accent' : 'bg-surface text-ink2 hover:text-ink'
                  }`}
                >
                  {item.label}
                </button>
              )
            })}
          </div>
        </Row>
        <Row label="Birth year" hint="Optional, on-device context. It never changes an earned hold or unlock.">
          <input
            value={birthYear}
            onChange={(event) => setBirthYear(event.target.value.replace(/\D/g, '').slice(0, 4))}
            inputMode="numeric"
            placeholder="Optional"
            aria-label="Birth year"
            className="w-24 rounded-control border border-line bg-raised min-h-11 px-3 text-center text-body text-ink outline-none focus:border-accent"
          />
          <button
            onClick={() => {
              const parsed = Number(birthYear)
              const current = new Date().getFullYear()
              if (birthYear && (!Number.isInteger(parsed) || parsed < 1920 || parsed > current)) {
                pushToast(`Enter a year from 1920 to ${current}.`, 'danger')
                return
              }
              dispatch({ type: 'SET_PROFILE', patch: { birthYear: birthYear ? parsed : undefined } })
              pushToast('Athlete profile saved.', 'success')
            }}
            aria-label="Save birth year"
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            Save
          </button>
        </Row>
        <Row
          label="Joint / injury note"
          hint="The coach uses this to require a fresh readiness check before loading."
          stack
        >
          <div className="flex min-w-0 flex-1 flex-wrap gap-2">
            <input
              value={injuryNote}
              onChange={(e) => setInjuryNote(e.target.value)}
              placeholder="e.g. left wrist feels irritated"
              aria-label="Joint or injury note"
              className="min-w-52 flex-1 min-h-11 rounded-control border border-line bg-raised px-3 text-body text-ink outline-none focus:border-accent"
            />
            <button
              onClick={() => {
                dispatch({ type: 'SET_PROFILE', patch: { injuryNote: injuryNote.trim() || undefined } })
                pushToast('Joint note saved.', 'success')
              }}
              aria-label="Save joint or injury note"
              className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
            >
              Save
            </button>
          </div>
        </Row>
        <Row
          label="Joint reports"
          hint="What the coach is currently reading. Mark a report you made by mistake; to say something has settled, just answer the next check-in."
          stack
        >
          <JointReports />
        </Row>
        <Row
          label="Bodyweight"
          hint={
            lastWeight
              ? `Last logged ${fmtWeight(lastWeight.value, s.units)} on ${fmtDate(lastWeight.at)}.`
              : 'Not logged yet. Optional context for interpreting strength-to-weight progress.'
          }
        >
          <button
            onClick={() => setLoggingWeight(true)}
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            Log now
          </button>
        </Row>
        <Row
          label="Bodyweight reminders"
          hint="Off by default. When on, the app asks for your weight now and then (never under 18). It is context for strength-to-weight progress only — this app has no weight-loss or calorie features."
        >
          <Toggle label="Bodyweight reminders" on={s.trackBodyweight === true} onChange={(v) => set({ trackBodyweight: v })} />
        </Row>
        <Row label="Session length" hint="Generated sessions trim themselves to fit this budget.">
          <Stepper
            label="session length"
            value={s.sessionMinutes}
            onChange={(v) => set({ sessionMinutes: v })}
            min={15}
            max={45}
            step={5}
            format={(v) => `${v} min`}
          />
        </Row>
      </div>

      <SectionTitle>Appearance</SectionTitle>
      <div className="rounded-card border border-line bg-surface px-4">
        <Row label="Units" hint="Used for bodyweight and height.">
          <div className="flex overflow-hidden rounded-control border border-line">
            {(['metric', 'imperial'] as const).map((u) => (
              <button
                key={u}
                onClick={() => set({ units: u })}
                aria-pressed={s.units === u}
                className={`min-h-11 px-4 text-footnote font-medium transition ${
                  s.units === u ? 'bg-accent text-on-accent' : 'bg-surface text-ink2 hover:text-ink'
                }`}
              >
                {u === 'metric' ? 'kg / cm' : 'lb / ft'}
              </button>
            ))}
          </div>
        </Row>
        <Row label="Theme">
          <div className="flex overflow-hidden rounded-control border border-line">
            {(['dark', 'light', 'system'] as const).map((t) => (
              <button
                key={t}
                onClick={() => set({ theme: t })}
                aria-pressed={s.theme === t}
                className={`flex items-center gap-1.5 min-h-11 px-4 text-footnote font-medium capitalize transition ${
                  s.theme === t ? 'bg-accent text-on-accent' : 'bg-surface text-ink2 hover:text-ink'
                }`}
              >
                {t === 'dark' ? <Icon name="moon" size={14} /> : t === 'light' ? <Icon name="sun" size={14} /> : <Icon name="monitor" size={14} />}
                {t}
              </button>
            ))}
          </div>
        </Row>
      </div>

      <SectionTitle>Training</SectionTitle>
      <div className="rounded-card border border-line bg-surface px-4">
        <Row
          label="Check this phone"
          hint={
            lastCheck
              ? deviceCheckAdvice(lastCheck).length
                ? `Checked ${fmtDate(lastCheck.at)}: ${deviceCheckAdvice(lastCheck).length} thing${
                    deviceCheckAdvice(lastCheck).length === 1 ? '' : 's'
                  } to fix — open it to see what.`
                : `Checked ${fmtDate(lastCheck.at)}: everything a session needs works here.`
              : 'Not checked on this phone yet. Thirty seconds: the chime, the spoken call, the camera, the screen staying on, sharing.'
          }
        >
          <button
            onClick={() => setCheckingDevice(true)}
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            {lastCheck ? 'Check again' : 'Check'}
          </button>
        </Row>
        <Row label="Include warm-up blocks" hint="Wrist prep and scapula activation at the start of generated sessions.">
          <Toggle label="Include warm-up blocks" on={s.warmup} onChange={(v) => set({ warmup: v })} />
        </Row>
        <Row label="Rest after main work" hint="Two to three minutes is common coaching practice for hard holds.">
          <Stepper
            label="rest after main work"
            value={s.restMainSec}
            onChange={(v) => set({ restMainSec: v })}
            min={30}
            max={300}
            step={15}
            format={(v) => `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`}
          />
        </Row>
        <Row
          label="Phone within reach on Path holds"
          hint={
            s.phoneWithinReach
              ? 'Starting answer: within reach, so main Path holds use your calibrated delay below. Each set can still be corrected with one tap on the rest screen.'
              : s.walkBackSec !== undefined
                ? `Across the room: main Path holds allow your measured ${s.walkBackSec.toFixed(1)}s walk back. Each set can be corrected with one tap on the rest screen.`
                : 'Starting answer: across the room, so main Path holds allow 5.0s for climbing out and walking back — measure your own walk to replace it. Each set can be corrected with one tap on the rest screen.'
          }
        >
          {!s.phoneWithinReach ? (
            <button
              onClick={() => setMeasuringWalk(true)}
              className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
            >
              {s.walkBackSec !== undefined ? 'Re-measure' : 'Measure my walk'}
            </button>
          ) : null}
          <Toggle
            on={s.phoneWithinReach}
            onChange={(v) => set({ phoneWithinReach: v })}
            label="Phone within reach on Path holds"
          />
        </Row>
        <Row
          label="Stop reaction delay"
          hint={
            s.phoneWithinReach
              ? 'Your calibrated delay, now used for every timed hold including main Path holds.'
              : `Your calibrated delay for regular holds — ones you stop with the phone in reach, such as a lean. Main Path holds use ${(s.walkBackSec ?? PROGRESSION_STOP_LATENCY_SEC).toFixed(1)}s instead — see the setting above.`
          }
        >
          <button
            onClick={() => setCalibrating(true)}
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            Calibrate
          </button>
          <Stepper
            label="stop reaction delay"
            value={Math.round(s.stopLatencySec * 10)}
            onChange={(v) => set({ stopLatencySec: v / 10 })}
            min={0}
            // Main Path holds use their own 5s timing. This still needs room
            // for a deliberately calibrated regular-hold delay up to 5s.
            max={50}
            step={1}
            format={(v) => `${(v / 10).toFixed(1)}s`}
          />
        </Row>
        <Row label="Rest after accessories">
          <Stepper
            label="rest after accessories"
            value={s.restAccessorySec}
            onChange={(v) => set({ restAccessorySec: v })}
            min={15}
            max={240}
            step={15}
            format={(v) => `${Math.floor(v / 60)}:${String(v % 60).padStart(2, '0')}`}
          />
        </Row>
      </div>

      <SectionTitle>Camera</SectionTitle>
      <div className="rounded-card border border-line bg-surface px-4">
        <Row
          label="Film main holds"
          hint="Records main holds and push-up sets for form review. Filmed checks count toward progression unlocks. Sets still save as PRs when filming is off. A full backup includes saved clips."
        >
          <Toggle label="Film main holds" on={s.recordForm} onChange={(v) => set({ recordForm: v })} />
        </Row>
        <Row
          label="Auto form check"
          hint="Analyses each supported filmed hold as soon as the clip is ready, on this device. The first check downloads the checker if it is not here yet (see Camera checker download, below); later checks are faster."
        >
          <Toggle label="Auto form check" on={s.autoAnalyze} onChange={(v) => set({ autoAnalyze: v })} />
        </Row>
        <Row
          label="Live elbow cue (beta)"
          hint="During a filmed hold, says “lock your elbows” once if the camera sees them stay bent for about a second. Runs the pose model while recording, so it uses more battery and may slow older phones; the verdict after the set is unchanged."
        >
          <Toggle label="Live elbow cue (beta)" on={s.liveCues === true} onChange={(v) => set({ liveCues: v })} />
        </Row>
        <Row
          label="Lockout calibration"
          hint={
            s.lockoutDeg !== undefined
              ? `Your locked arms read ${s.lockoutDeg}° on your camera${s.lockoutCalibratedAt ? ` (measured ${new Date(s.lockoutCalibratedAt).toLocaleDateString()})` : ''}, so bent arms are named from about ${s.lockoutDeg - 8}° down.`
              : 'Not calibrated: bent arms are named from about 165° down, because a phone reads a locked elbow a little short of 180°. Film your own lockout once to measure from it instead.'
          }
        >
          {s.lockoutDeg !== undefined ? (
            <button
              onClick={() => set({ lockoutDeg: undefined, lockoutCalibratedAt: undefined })}
              className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
            >
              Clear
            </button>
          ) : null}
          <button
            onClick={() => setCalibratingLockout(true)}
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            {s.lockoutDeg !== undefined ? 'Recalibrate' : 'Calibrate'}
          </button>
        </Row>
        <Row
          label="Camera checker download"
          hint={
            modelState === 'ready'
              ? offline === 'ready'
                ? 'Downloaded, and its files are confirmed cached on this device — form checks work offline.'
                : offline === 'missing'
                  ? 'Downloaded before, but its files are no longer cached (browsers clear storage). Download again to use it offline.'
                  : offline === 'checking'
                    ? 'Previously downloaded. Checking whether its files are still cached…'
                    : 'Previously downloaded. This browser cannot confirm the files are still cached, so offline use is not guaranteed.'
              : `The form checker is not built into the app: the first time it runs, this device fetches it — the pose model from Google’s file hosting (${POSE_DOWNLOAD_HOSTS.model}) and the code that runs it from jsDelivr (${POSE_DOWNLOAD_HOSTS.runtime}), a multi-megabyte download. Only the request for those files goes out; nothing you film or log is sent. Fetch it here on a connection you trust instead of mid-workout on gym wi-fi; afterwards it is kept on this device and works offline.`
          }
        >
          <button
            onClick={() => {
              setModelState('loading')
              void downloadPoseModel().then(
                () => {
                  setModelState('ready')
                  pushToast('Camera checker ready — it now works offline.', 'success')
                },
                () => {
                  setModelState('error')
                  pushToast('Could not download it. Check your connection and try again.', 'danger')
                },
              )
            }}
            disabled={modelState === 'loading' || (modelState === 'ready' && offline === 'ready')}
            aria-busy={modelState === 'loading'}
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-50"
          >
            {modelState === 'ready'
              ? offline === 'ready'
                ? 'Cached'
                : 'Download again'
              : modelState === 'loading'
                ? 'Downloading…'
                : modelState === 'error'
                  ? 'Retry download'
                  : 'Download now'}
          </button>
        </Row>
        <Row
          label="Saved form clips"
          hint={`${clipCount} clip${clipCount === 1 ? '' : 's'} · ${(clipBytes / 1048576).toFixed(1)} MB. Kept for ${CLIP_RETENTION_DAYS} days then deleted automatically — pinned clips are kept for good.`}
        >
          <button
            onClick={() => {
              void clearAllClips().then((ok) => {
                if (ok) {
                  setClipCount(0)
                  setClipBytes(0)
                  pushToast('Form clips deleted.', 'info')
                } else {
                  pushToast('The clips could not be deleted. Try again.', 'danger')
                }
              })
            }}
            disabled={clipCount === 0}
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink disabled:opacity-40"
          >
            Delete all
          </button>
        </Row>
      </div>

      <SectionTitle>Sounds & screen</SectionTitle>
      <div className="rounded-card border border-line bg-surface px-4">
        <Row label="Sounds" hint="Start/stop chimes, PR fanfares.">
          <Toggle label="Sounds" on={s.sound} onChange={(v) => set({ sound: v })} />
        </Row>
        <Row
          label="Play through the silent switch"
          hint="iPhone: with the ring switch on silent, Safari mutes the app's chimes and beeps, the target call included. This plays them anyway — music in another app pauses while they play."
        >
          <Toggle
            label="Play through the silent switch"
            on={s.soundThroughSilent === true}
            onChange={(v) => set({ soundThroughSilent: v })}
          />
        </Row>
        <Row label="Voice cues" hint="Spoken counts every 5s mid-hold, plus go/target calls — you can't read a screen upside-down.">
          <Toggle label="Voice cues" on={s.voice} onChange={(v) => set({ voice: v })} />
        </Row>
        <Row label="Countdown beeps" hint="3-2-1 ticks before holds and rests (voice replaces these when it's on).">
          <Toggle label="Countdown beeps" on={s.beeps} onChange={(v) => set({ beeps: v })} />
        </Row>
        <Row label="Volume">
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={s.volume}
            onChange={(e) => set({ volume: Number(e.target.value) })}
            aria-label="Sound volume"
            // Tall enough to grab on a phone: a bare range input is 16px high.
            className="h-11 w-36 cursor-pointer"
          />
          <button
            onClick={() => sfx.pr()}
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            Test
          </button>
        </Row>
      </div>

      <SectionTitle>Updates</SectionTitle>
      <div className="rounded-card border border-line bg-surface px-4">
        <Row label="What's new" hint="Every update to the app, newest first.">
          <button
            onClick={() => go('updates')}
            className="inline-flex items-center gap-1.5 rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            Update log
            <Icon name="chevronR" size={14} />
          </button>
        </Row>
      </div>

      <SectionTitle>Problem reports</SectionTitle>
      <div className="rounded-card border border-line bg-surface px-4">
        <div className="flex items-start gap-3 border-b border-line py-4">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-control bg-accent-soft text-accent-text">
            <Icon name="info" size={17} />
          </span>
          <div className="min-w-0">
            <div className="text-body font-medium text-ink">
              {reportCount} saved camera problem {reportCount === 1 ? 'report' : 'reports'}
            </div>
            <p className="mt-0.5 text-footnote leading-relaxed text-ink2">
              Reports stay on this device until you delete them. Nothing is uploaded automatically.
              {reportCount > 0 ? ` Copied videos use ${(reportBytes / 1048576).toFixed(1)} MB.` : ''}
            </p>
          </div>
        </div>
        <Row
          label="Export problem reports"
          hint="Downloads one sendable JSON file with each reported video, camera score, measurements, frame-by-frame working and optional note."
        >
          <button
            onClick={() => {
              setExportingReports(true)
              void exportProblemReports()
                .then((count) => {
                  if (!count) throw new Error('There are no problem reports to export.')
                  pushToast(`${count} problem ${count === 1 ? 'report' : 'reports'} exported.`, 'success', 4500)
                })
                .catch((error) => {
                  pushToast(error instanceof Error ? error.message : 'Problem reports could not be exported.', 'danger')
                })
                .finally(() => setExportingReports(false))
            }}
            disabled={reportCount === 0 || exportingReports}
            aria-busy={exportingReports}
            className="inline-flex items-center gap-1.5 rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon name="download" size={15} /> {exportingReports ? 'Preparing…' : 'Export reports'}
          </button>
        </Row>
        <Row
          label="Delete problem reports"
          hint="Permanently removes the saved report copies. Your normal form clips and training history are not affected."
        >
          <button
            onClick={() => setConfirmDeleteReports(true)}
            disabled={reportCount === 0}
            className="inline-flex items-center gap-1.5 rounded-control border border-danger/30 bg-danger-soft min-h-11 px-4 text-footnote font-semibold text-danger-text disabled:cursor-not-allowed disabled:opacity-40"
          >
            <Icon name="trash" size={15} /> Delete reports
          </button>
        </Row>
      </div>

      <SectionTitle>Your data</SectionTitle>
      <div className="rounded-card border border-line bg-surface px-4">
        <Row
          label="On-device safety"
          hint={
            storage === null
              ? 'Data lives in this browser, plus an automatic second on-device backup.'
              : storage.persisted
                ? `Protected — the browser won't auto-delete this data.${storage.usageBytes !== null ? ` Using ${Math.max(1, Math.round(storage.usageBytes / 1024))} KB.` : ''} A second on-device backup updates automatically.`
                : 'Best-effort — the browser could clear this under disk pressure. A second on-device backup updates automatically; exporting a file is still the strongest protection.'
          }
        >
          {storage !== null && storage.persisted === false ? (
            <button
              onClick={() =>
                void requestPersistence().then((granted) => {
                  void storageInfo().then(setStorage)
                  pushToast(granted ? 'Storage is now protected.' : 'Browser declined — install the app or export backups.', granted ? 'success' : 'info', 4500)
                })
              }
              className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
            >
              Protect
            </button>
          ) : (
            <span className={`text-footnote font-semibold ${storage?.persisted ? 'text-ok-text' : 'text-ink3'}`}>
              {storage === null ? '…' : storage.persisted ? '✓ Protected' : '—'}
            </span>
          )}
        </Row>
        <Row
          label="Install on this device"
          hint={
            installed === 'installed'
              ? 'Installed — it opens full-screen and works without signal (the camera check too, once its checker has been downloaded here).'
              : `${INSTALL_STEPS[installed]} An installed app opens full-screen and works without signal (the camera check too, once its checker has been downloaded there)${
                  installed === 'ios-tab'
                    ? ', and Safari’s clean-up of sites not opened for about a week does not apply to it. It starts empty — export a backup here first, then choose “I have a backup file” on its first screen. Afterwards, run Check this phone once.'
                    : '.'
                }`
          }
        >
          <span className={`text-footnote font-semibold ${installed === 'installed' ? 'text-ok-text' : 'text-ink3'}`}>
            {installed === 'installed' ? '✓ Installed' : 'In a browser tab'}
          </span>
        </Row>
        <Row
          label="Export backup"
          hint={`Training history, settings, places and saved form videos. You get a ZIP if you have videos or a JSON file otherwise. Last full export ${state.lastBackupAt ? fmtDate(state.lastBackupAt) : '— none yet'}.`}
        >
          <BackupButton className="inline-flex items-center gap-1.5 rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink">
            <Icon name="download" size={15} /> Export
          </BackupButton>
        </Row>
        <Row label="Training data only" hint="A smaller, restorable JSON file with your history and settings. Video files are omitted.">
          <BackupButton logsOnly className="min-h-11 rounded-control border border-line bg-raised px-4 text-footnote font-medium text-ink2">Save JSON</BackupButton>
        </Row>
        <Row
          label="Export sets as CSV"
          hint="Every skill hold and gym set, one row each, for a spreadsheet."
        >
          <button
            onClick={() => exportCsv(state)}
            className="inline-flex items-center gap-1.5 rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            <Icon name="download" size={15} /> CSV
          </button>
        </Row>
        <Row label="Import backup" hint="Choose a Fitness Lab ZIP or JSON backup to review its contents.">
          <input
            ref={fileRef}
            type="file"
            accept={BACKUP_ACCEPT}
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0]
              if (f) void stageImport(f)
              e.target.value = ''
            }}
          />
          <button
            onClick={() => fileRef.current?.click()}
            disabled={readingImport}
            aria-busy={readingImport}
            className="inline-flex items-center gap-1.5 rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            <Icon name="upload" size={15} /> {readingImport ? 'Reading…' : 'Import'}
          </button>
        </Row>
        <Row label="Load sample data" hint="See the app fully populated with 9 weeks of plausible training. Replaces current data.">
          <button
            onClick={() => setConfirmSample(true)}
            className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
          >
            Load sample
          </button>
        </Row>
        {quarantine ? (
          <Row
            label="Unreadable data kept aside"
            hint={`Saved data that could not be read on ${fmtDate(quarantine.at)} was kept exactly as it was, instead of being overwritten. Download it for a support request, or delete it.`}
          >
            <button
              onClick={() => {
                const url = URL.createObjectURL(new Blob([quarantine.raw], { type: 'application/json' }))
                const a = document.createElement('a')
                a.href = url
                a.download = 'calisthenics-lab-unreadable-data.json'
                document.body.appendChild(a)
                a.click()
                a.remove()
                window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
              }}
              className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
            >
              Download
            </button>
            <button
              onClick={() => {
                clearQuarantine()
                setQuarantine(quarantinedData())
                pushToast('The unreadable copy was deleted.', 'info')
              }}
              className="rounded-control border border-line bg-raised min-h-11 px-4 text-footnote font-medium text-ink2 hover:text-ink"
            >
              Delete
            </button>
          </Row>
        ) : null}
        <Row label="Reset everything" hint="Deletes all local data. There is no undo (export first!).">
          <button
            onClick={() => setConfirmReset(true)}
            className="inline-flex items-center gap-1.5 rounded-control border border-danger/30 bg-danger-soft min-h-11 px-4 text-footnote font-semibold text-danger-text"
          >
            <Icon name="trash" size={15} /> Reset
          </button>
        </Row>
      </div>

      <SectionTitle>About</SectionTitle>
      <div className="rounded-card border border-line bg-surface p-4 text-footnote leading-relaxed text-ink2">
        <p>
          <span className="font-display font-semibold text-ink">{APP_NAME}</span> · a local-first training companion
          for the planche, front lever, handstand push-up, 90° hold and human flag. Everything you log and film is
          kept in this browser: there is no account, and none of it is uploaded.
        </p>
        <p className="mt-2">
          One part of the app is fetched separately. The camera form checker is downloaded the first time it runs — the
          pose model from Google’s file hosting ({POSE_DOWNLOAD_HOSTS.model}), the code that runs it from jsDelivr (
          {POSE_DOWNLOAD_HOSTS.runtime}) — and from then on it works on this device. That download is a request for
          files, as loading the app itself is; your clips and your log are not part of it.
        </p>
        <p className="mt-2">
          Progressions follow common gymnastics-strength practice (leans → frog → tuck → advanced tuck → one-leg →
          straddle → full). Coaches commonly report the road taking 1–3+ years depending on starting point, bodyweight
          and consistency — estimates, not measurements, and a long road is normal, not failure.
        </p>
        <p className="mt-2 text-ink3">
          Not medical advice. Straight-arm work is demanding on wrists, elbows and shoulders — train smart, rest hard,
          and see a professional about persistent pain.
        </p>
        {/* Deliberately understated and last: the bench is a diagnostic, not a
            feature. It is worth surfacing at all because the form check is the
            one part of the app whose answer you cannot sanity-check by reading
            it — here you can hand it a position with known angles, or your own
            footage, and watch what it makes of them. */}
        <p className="mt-3 border-t border-line pt-3 text-footnote text-ink3">
          Curious how the camera form check decides?{' '}
          <a href="#devlab" className="font-medium text-accent-text underline-offset-2 hover:underline">
            Open the form judge bench
          </a>{' '}
          to run it against known positions or your own clip.
        </p>
      </div>

      <MeasurePrompt open={loggingWeight} onClose={() => setLoggingWeight(false)} />

      <Modal
        open={confirmDeleteReports}
        onClose={() => setConfirmDeleteReports(false)}
        label="Delete problem reports"
      >
        <div className="p-6">
          <div className="pr-10">
            <h2 className="font-display text-title2 font-semibold text-ink">Delete all problem reports?</h2>
            <p className="mt-1.5 text-body leading-relaxed text-ink2">
              This permanently deletes {reportCount} saved problem {reportCount === 1 ? 'report' : 'reports'},
              including the copied videos and diagnostics. Your regular form clips, sessions and progress stay
              untouched.
            </p>
          </div>
          <div className="mt-5 flex gap-2.5">
            <button
              onClick={() => setConfirmDeleteReports(false)}
              className="flex-1 rounded-control border border-line bg-surface py-3 text-body font-medium text-ink"
            >
              Cancel
            </button>
            <button
              onClick={() => {
                void clearAllProblemReports().then((ok) => {
                  if (!ok) {
                    pushToast('Problem reports could not be deleted. Try again.', 'danger')
                    return
                  }
                  setReportCount(0)
                  setReportBytes(0)
                  setConfirmDeleteReports(false)
                  pushToast('Problem reports deleted.', 'info')
                })
              }}
              className="flex-1 rounded-control bg-danger-solid py-3 text-body font-semibold text-white"
            >
              Delete reports
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={checkingDevice}
        onClose={() => {
          setCheckingDevice(false)
          setLastCheck(readDeviceCheck())
        }}
        label="Check this phone"
      >
        <DeviceCheck
          soundOn={s.sound}
          voiceOn={s.voice}
          onDone={() => {
            setCheckingDevice(false)
            setLastCheck(readDeviceCheck())
          }}
        />
      </Modal>
      <Modal open={addingSkill} onClose={() => setAddingSkill(false)} label="Add a skill" wide>
        {addingSkill ? <AddSkill onClose={() => setAddingSkill(false)} onAdded={() => setAddingSkill(false)} /> : null}
      </Modal>
      <Modal open={calibratingLockout} onClose={() => setCalibratingLockout(false)} label="Calibrate your lockout">
        {calibratingLockout ? (
          <LockoutCalibrator
            onDone={(deg) => {
              set({ lockoutDeg: deg, lockoutCalibratedAt: Date.now() })
              setCalibratingLockout(false)
              pushToast(`Lockout set to ${deg}°. Bent arms are now measured from it.`, 'success')
            }}
          />
        ) : null}
      </Modal>
      <Modal open={measuringWalk} onClose={() => setMeasuringWalk(false)} label="Measure your walk back">
        <WalkBackCalibrator
          onDone={(sec) => {
            set({ walkBackSec: sec })
            setMeasuringWalk(false)
            pushToast(`Walk back set to ${sec.toFixed(1)}s for main Path holds.`, 'success')
          }}
        />
      </Modal>
      <Modal open={calibrating} onClose={() => setCalibrating(false)} label="Calibrate reaction delay">
        <LatencyCalibrator
          onDone={(sec) => {
            set({ stopLatencySec: sec })
            setCalibrating(false)
            pushToast(`Reaction delay set to ${sec.toFixed(1)}s.`, 'success')
          }}
        />
      </Modal>

      <Modal open={confirmSample} onClose={() => setConfirmSample(false)} label="Load sample data">
        <div className="p-6">
          <h2 className="font-display text-title2 font-semibold text-ink">Load sample data?</h2>
          <p className="mt-1.5 text-body text-ink2">
            This replaces your current log with 9 weeks of demo history. Your settings are kept. Export a backup first
            if anything here matters.
          </p>
          <div className="mt-5 flex gap-2.5">
            <button
              onClick={() => setConfirmSample(false)}
              className="flex-1 rounded-control border border-line bg-surface py-3 text-body font-medium text-ink"
            >
              Cancel
            </button>
            <button
              onClick={() => {
                const sample = buildSampleState()
                dispatch({
                  type: 'REPLACE',
                  state: { ...sample, settings: state.settings, name: state.name || sample.name },
                  reason: 'sample',
                })
                setConfirmSample(false)
                pushToast('Sample data loaded.', 'success')
              }}
              className="flex-1 rounded-control bg-accent py-3 text-body font-semibold text-on-accent"
            >
              Load sample
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={pendingImport !== null}
        onClose={() => {
          if (!importBusy) setPendingImport(null)
        }}
        label="Confirm import"
      >
        {pendingImport ? (
          <div className="p-6">
            <h2 className="pr-10 font-display text-title2 font-semibold text-ink">Replace training history?</h2>
            <p className="mt-1.5 text-body leading-relaxed text-ink2">
              The file holds{' '}
              <span className="font-semibold text-ink">
                {pendingImport.report.sessionsKept} skill and {pendingImport.state.gym?.sessions.length ?? 0} gym sessions
              </span>
              . Importing replaces the{' '}
              <span className="font-semibold text-ink">
                {state.sessions.length} skill session{state.sessions.length === 1 ? '' : 's'}
              </span>{' '}
              on this device, along with records, achievements and settings.
            </p>
            <p className="mt-2 text-footnote leading-relaxed text-ink2">
              {pendingImport.clips.length ? `The file includes ${pendingImport.clips.length} saved video${pendingImport.clips.length === 1 ? '' : 's'} and their pins.` :
                'This file contains training data only.'} Videos already on this device stay in your clip library.
            </p>
            {(() => {
              const here = dataOnDevice(state)
              const parts = [
                here.gymSessions ? `${here.gymSessions} gym session${here.gymSessions === 1 ? '' : 's'}` : null,
                here.places ? `${here.places} place${here.places === 1 ? '' : 's'} with their kit` : null,
                here.activities ? `${here.activities} logged activit${here.activities === 1 ? 'y' : 'ies'}` : null,
              ].filter((part): part is string => part !== null)
              return parts.length ? (
                <p className="mt-1.5 text-body leading-relaxed text-ink2">
                  The gym side is replaced too: <span className="font-semibold text-ink">{parts.join(', ')}</span>.
                </p>
              ) : null
            })()}
            <ReplaceOpenWorkouts workouts={pendingImport.openWorkouts} accepted={replaceOpen} onChange={setReplaceOpen} />
            {reportHasLosses(pendingImport.report) || pendingImport.report.futureSessions > 0 ? (
              <div className="mt-3 rounded-control border border-accent/30 bg-accent-soft px-3.5 py-3 text-footnote leading-relaxed text-ink">
                <div className="font-semibold">Not everything in the file can be imported as it is:</div>
                <ul className="mt-1 list-disc space-y-0.5 pl-5">
                  {pendingImport.report.rejectedSessions.length ? (
                    <li>
                      {pendingImport.report.rejectedSessions.length} session
                      {pendingImport.report.rejectedSessions.length === 1 ? '' : 's'} left out (
                      {[...new Set(pendingImport.report.rejectedSessions.map((r) => r.reason))].join('; ')})
                    </li>
                  ) : null}
                  {pendingImport.report.duplicateSessions ? (
                    <li>
                      {pendingImport.report.duplicateSessions} exact duplicate{' '}
                      {pendingImport.report.duplicateSessions === 1 ? 'copy' : 'copies'} of a session left out — the
                      session itself is kept once
                    </li>
                  ) : null}
                  {pendingImport.report.conflictingSessions ? (
                    <li>
                      {pendingImport.report.conflictingSessions} session
                      {pendingImport.report.conflictingSessions === 1 ? '' : 's'} sharing an id with different content
                      set aside
                    </li>
                  ) : null}
                  {pendingImport.report.droppedSets.map((d) => (
                    <li key={d.reason}>
                      {d.count} set{d.count === 1 ? '' : 's'} dropped: {d.reason}
                    </li>
                  ))}
                  {pendingImport.report.repairedSets ? (
                    <li>
                      {pendingImport.report.repairedSets} set{pendingImport.report.repairedSets === 1 ? '' : 's'} kept as
                      history with a field repaired — {pendingImport.report.repairedSets === 1 ? 'it' : 'they'} will not
                      count toward unlocking
                    </li>
                  ) : null}
                  {pendingImport.report.gymLosses.length ? (
                    <li>
                      {pendingImport.report.gymLosses.length} gym record
                      {pendingImport.report.gymLosses.length === 1 ? '' : 's'} left out or repaired (
                      {[...new Set(pendingImport.report.gymLosses)].slice(0, 4).join('; ')})
                    </li>
                  ) : null}
                  {pendingImport.report.futureSessions ? (
                    <li>
                      {pendingImport.report.futureSessions} session
                      {pendingImport.report.futureSessions === 1 ? ' is' : 's are'} dated in the future and will be
                      ignored by goals and readiness until that date
                    </li>
                  ) : null}
                </ul>
                {reportHasLosses(pendingImport.report) ? (
                  <label className="mt-2 flex items-start gap-2 text-footnote">
                    <input
                      type="checkbox"
                      checked={acceptLosses}
                      onChange={(event) => setAcceptLosses(event.target.checked)}
                      className="mt-0.5 h-4 w-4 accent-[var(--t-accent)]"
                    />
                    I understand these will not be imported as they are in the file.
                  </label>
                ) : null}
              </div>
            ) : null}
            {state.sessions.length > 0 || state.gym?.sessions.length ? (
              <p className="mt-2 text-footnote leading-relaxed text-ink3">
                If you have not exported what is here yet, cancel and do that first.
              </p>
            ) : null}
            <div className="mt-5 flex gap-2.5">
              <button
                onClick={() => setPendingImport(null)}
                disabled={importBusy}
                className="flex-1 rounded-control border border-line bg-surface py-3 text-body font-medium text-ink disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={() => void applyImport()}
                disabled={importBusy || (pendingImport.openWorkouts.length > 0 && !replaceOpen) || (reportHasLosses(pendingImport.report) && !acceptLosses)}
                aria-busy={importBusy}
                className="flex-1 rounded-control bg-danger-solid py-3 text-body font-semibold text-white disabled:opacity-50"
              >
                {importBusy ? 'Importing…' : 'Replace my data'}
              </button>
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={confirmReset}
        onClose={() => {
          if (!resetBusy) setConfirmReset(false)
        }}
        label="Reset all data"
      >
        <div className="p-6">
          <h2 className="pr-10 font-display text-title2 font-semibold text-ink">Reset all data?</h2>
          <p className="mt-1.5 text-body text-ink2">
            Sessions, records, unlocks, achievements, joint reports, form clips, problem reports, an unfinished
            workout and every recovery copy will be permanently deleted from this browser. Your app settings (theme,
            sound, timers) are kept.
          </p>
          <div className="mt-5 flex gap-2.5">
            <button
              onClick={() => setConfirmReset(false)}
              disabled={resetBusy}
              className="flex-1 rounded-control border border-line bg-surface py-3 text-body font-medium text-ink disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              onClick={() => void resetEverything()}
              disabled={resetBusy}
              aria-busy={resetBusy}
              className="flex-1 rounded-control bg-danger-solid py-3 text-body font-semibold text-white disabled:opacity-60"
            >
              {resetBusy ? 'Deleting…' : 'Delete everything'}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  )
}
