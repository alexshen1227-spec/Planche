// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AutoForm, Session, SetLog } from '../types'
import { stepAfter } from '../data/progressions'
import { applySession } from '../lib/engine'
import { makeAthlete } from '../lib/plan/wholeAthleteLoop'
import { StoreProvider, useStore } from '../lib/store'
import { ClipGallery } from './ClipGallery'
import { mergeModelReading } from './FormCheckRow'
import { Toasts } from './Toasts'

// "I did a 22s tuck today and forgot to press the button" — asked by the athlete. The hold was filmed and the
// camera judged it, but the session was saved without their answer. Learn → Tuck planche → Your recorded sets →
// Review set takes the answer later; this drives that screen, with the clip store standing in for IndexedDB.

const { T0, listSavedClips } = vi.hoisted(() => ({
  T0: new Date(2026, 10, 28, 17, 0, 0).getTime(), listSavedClips: vi.fn(),
}))

vi.mock('../lib/confetti', () => ({ confetti: () => {} }))
vi.mock('../lib/clips', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/clips')>()),
  listClips: listSavedClips,
  getClipBlob: async () => new Blob(['clip'], { type: 'video/webm' }),
}))

/** A 22s tuck, filmed and read clean by the camera, saved with the camera's suggestion and no answer. */
function savedUnrated() {
  const auto: AutoForm = { issues: [], heldIssues: [], confidence: 0.9, score: 95, cleanSeconds: 22, cleanRatio: 1, coverage: 1, analysedSec: 22, analysedFromSec: 0 }
  const hold: SetLog = {
    exerciseId: 'tuck-planche', kind: 'hold', value: 22, target: 20, section: 'main', at: T0 + 60_000,
    timing: { method: 'stopwatch', allowanceSec: 5, allowance: 'walk-back' }, clipKey: 'clip-1',
    form: mergeModelReading(undefined, { auto, suggestedRating: 'clean', suggestedIssues: [] }),
  }
  const session: Session = { id: 's-1', startedAt: T0, endedAt: T0 + 30 * 60_000, workoutName: 'Path session', workoutKind: 'auto', stepId: 'tuck', sets: [hold] }
  return applySession(makeAthlete({ skills: ['planche'] }), session).next
}

function Step() {
  const { state } = useStore()
  return <output aria-label="Current step">{state.stepId}</output>
}

const step = () => screen.getByLabelText('Current step').textContent

beforeEach(() => {
  localStorage.clear()
  listSavedClips.mockReset().mockResolvedValue([{ key: 'clip-1', exerciseId: 'tuck-planche', at: T0 + 60_000, seconds: 27, bytes: 4096 }])
  window.matchMedia ??= ((query: string) => ({
    matches: false, media: query, onchange: null, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  URL.createObjectURL = vi.fn(() => 'blob:clip-1')
  URL.revokeObjectURL = vi.fn()
})
afterEach(cleanup)

it('unlocks the step when a saved hold is rated later from its clip, and says so', async () => {
  localStorage.setItem('planchelab.v1', JSON.stringify(savedUnrated()))
  render(<StoreProvider><Toasts /><Step /><ClipGallery exerciseId="tuck-planche" /></StoreProvider>)
  expect(step()).toBe('tuck')

  fireEvent.click(await screen.findByRole('button', { name: 'Review set' }))
  const dialog = await screen.findByRole('dialog', { name: 'Review a saved set' })
  // The camera's pick is not an answer, and must not look like one: highlighted, it read as already tapped.
  const clean = within(dialog).getByRole('button', { name: 'Clean' })
  expect(clean.getAttribute('aria-pressed')).toBe('false')
  expect(clean.className.split(/\s+/)).not.toContain('bg-accent-soft')
  expect(clean.className.split(/\s+/)).not.toContain('bg-accent')
  expect(clean.textContent).toContain('camera’s pick')
  expect(within(dialog).getByText(/^Not answered yet: Clean is the camera’s pick, not yours\./)).toBeTruthy()
  fireEvent.click(clean)
  expect(within(dialog).queryByText(/^Not answered yet/)).toBeNull()
  expect(clean.getAttribute('aria-pressed')).toBe('true')
  // Clean alone: the camera cannot see whether the feet touched, so nothing opens yet.
  const feet = await within(dialog).findByRole('button', { name: 'Feet stayed off the floor' })
  expect(step()).toBe('tuck')
  expect(screen.queryByText(/^Unlocked:/)).toBeNull()

  fireEvent.click(feet)
  const next = stepAfter('tuck')!
  expect(await screen.findByText(`Unlocked: ${next.name}!`)).toBeTruthy()
  expect(step()).toBe(next.id)

  // Changing the answer takes the step back, and says that too.
  fireEvent.click(within(dialog).getByRole('button', { name: 'Slipped' }))
  expect(await screen.findByText(`${next.name} is locked again: with this answer, the hold no longer counts toward it.`)).toBeTruthy()
  expect(step()).toBe('tuck')
}, 60_000)

it('shows the logged time throughout the gallery after a hold is re-timed', async () => {
  const fixture = savedUnrated()
  const set = fixture.sessions[0].sets[0]
  set.value = 6
  set.timing = { method: 'video', videoStartSec: 1.5, videoEndSec: 7.5 }
  localStorage.setItem('planchelab.v1', JSON.stringify(fixture))
  render(<StoreProvider><ClipGallery exerciseId="tuck-planche" /></StoreProvider>)
  await screen.findByRole('button', { name: 'Review set' })
  expect(screen.getByText(/· 6s$/, { selector: 'span.tnum' })).toBeTruthy()
  expect(screen.queryByText(/· 27s$/)).toBeNull()
  await waitFor(() => expect(document.querySelector('video')?.getAttribute('aria-label')).toContain('6s form check'))
})

it('closes a review when the clip disappears and keeps its saved set and the other footage', async () => {
  const remaining = { key: 'another', exerciseId: 'tuck-planche', at: T0, seconds: 6, bytes: 500 }
  const fixture = savedUnrated()
  localStorage.setItem('planchelab.v1', JSON.stringify(fixture))
  render(<StoreProvider><ClipGallery exerciseId="tuck-planche" /></StoreProvider>)
  fireEvent.click(await screen.findByRole('button', { name: 'Review set' }))
  expect(await screen.findByRole('dialog', { name: 'Review a saved set' })).toBeTruthy()
  listSavedClips.mockResolvedValue([remaining])
  fireEvent(window, new CustomEvent('planchelab:clips-changed', { detail: 'library' }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review a saved set' })).toBeNull())
  expect(screen.getAllByRole('button', { name: 'Pin as reference' })).toHaveLength(1)
  expect(JSON.parse(localStorage.getItem('planchelab.v1')!).sessions[0].sets[0].value).toBe(22)
})

it('keeps a clip linked to a different movement out of the reviewable evidence', async () => {
  const fixture = savedUnrated()
  fixture.sessions[0].sets[0].exerciseId = 'wall-handstand'
  localStorage.setItem('planchelab.v1', JSON.stringify(fixture))
  render(<StoreProvider><ClipGallery exerciseId="tuck-planche" /></StoreProvider>)
  expect(await screen.findByRole('button', { name: 'Check form (advisory)' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Review set' })).toBeNull()
})
