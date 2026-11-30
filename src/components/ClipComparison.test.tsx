// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ClipComparison } from './ClipComparison'
import { getClipBlob } from '../lib/clips'
import type { ReplaySource } from '../lib/clipAlignment'

vi.mock('../lib/clips', () => ({ getClipBlob: vi.fn() }))
const left: ReplaySource = { key: 'before', set: { exerciseId: 'wall-handstand', at: 1, kind: 'hold', value: 5, target: 5, section: 'main',
  timing: { method: 'video', videoStartSec: 3, videoEndSec: 8 } } }
const right: ReplaySource = { key: 'after', set: { exerciseId: 'wall-handstand', at: 2, kind: 'hold', value: 9, target: 9, section: 'main', recordingOffsetSec: 2 } }
const labels: [string, string] = ['Earlier', 'Later']
const bytes = new Blob(['fixture'], { type: 'video/mp4' })

function ready(label: string, duration: number) {
  const video = screen.getByLabelText<HTMLVideoElement>(label, { selector: 'video' })
  Object.defineProperty(video, 'duration', { value: duration })
  fireEvent.loadedMetadata(video)
  return video
}

beforeEach(() => {
  URL.createObjectURL = vi.fn(() => 'blob:test')
  URL.revokeObjectURL = vi.fn()
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  vi.mocked(getClipBlob).mockResolvedValue(bytes)
})
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.mocked(getClipBlob).mockReset() })

it('loads both local blobs, scrubs from the common hold start, and changes alignment only for this replay', async () => {
  const instance = render(<ClipComparison clips={[left, right]} labels={labels} />)
  await screen.findByLabelText('Later', { selector: 'video' })
  const l = ready('Earlier', 12), r = ready('Later', 9)
  const slider = screen.getByRole('slider', { name: 'Scrub both clips' }) as HTMLInputElement
  await waitFor(() => expect(slider.min).toBe('2'))
  expect(l.currentTime).toBe(5)
  expect(r.currentTime).toBe(0)
  fireEvent.change(slider, { target: { value: '4' } })
  expect([l.currentTime, r.currentTime]).toEqual([7, 2])
  fireEvent.click(screen.getByRole('button', { name: 'Play both' }))
  await screen.findByRole('button', { name: 'Pause both' })
  expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', { name: 'Pause both' }))
  fireEvent.click(screen.getByText('Adjust start points'))
  fireEvent.change(screen.getByRole('slider', { name: 'Second clip start' }), { target: { value: '1' } })
  await waitFor(() => expect(slider.min).toBe('0'))
  expect([l.currentTime, r.currentTime]).toEqual([3, 1])
  fireEvent.click(screen.getByRole('button', { name: 'Restore recorded starts' }))
  expect([l.currentTime, r.currentTime]).toEqual([5, 0])
  instance.unmount()
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)
})

it('keeps loading distinct from missing, leaves the surviving clip playable, and retries a missing or undecodable side', async () => {
  let finish: ((blob: Blob | null) => void) | undefined
  vi.mocked(getClipBlob).mockImplementation((key) => key === 'after' ? new Promise((resolve) => { finish = resolve }) : Promise.resolve(bytes))
  render(<ClipComparison clips={[left, right]} labels={labels} />)
  await screen.findByLabelText('Earlier', { selector: 'video' })
  const l = ready('Earlier', 12)
  expect(screen.getByText('Loading clip…')).toBeTruthy()
  expect(screen.queryByText(/unavailable/)).toBeNull()
  await act(async () => finish!(null))
  expect(await screen.findByText(/unavailable on this device/)).toBeTruthy()
  expect(l.controls).toBe(true)
  vi.mocked(getClipBlob).mockResolvedValue(bytes)
  fireEvent.click(screen.getByRole('button', { name: 'Retry Later' }))
  await screen.findByLabelText('Later', { selector: 'video' })
  fireEvent.error(screen.getByLabelText('Later', { selector: 'video' }))
  expect(screen.getByText('This recording could not play.')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Retry Later' }))
  await screen.findByLabelText('Later', { selector: 'video' })
  ready('Later', 8)
  await waitFor(() => expect((screen.getByRole('button', { name: 'Play both' }) as HTMLButtonElement).disabled).toBe(false))
  expect(l.controls).toBe(false)
})

it('keeps the marked finish out of the recording tail when the replay start changes', async () => {
  const marked = { ...left, set: { ...left.set!, value: 1, timing: { method: 'video' as const, videoStartSec: 1, videoEndSec: 2 } } }
  render(<ClipComparison clips={[marked, { key: 'longer', reps: 3 }]} labels={labels} />)
  await screen.findByLabelText('Later', { selector: 'video' })
  const first = ready('Earlier', 5)
  ready('Later', 6)
  const shared = screen.getByRole('slider', { name: 'Scrub both clips' }) as HTMLInputElement
  await waitFor(() => expect(shared.max).toBe('1'))
  fireEvent.click(screen.getByText('Adjust start points'))
  const start = screen.getByRole('slider', { name: 'First clip start' })
  fireEvent.change(start, { target: { value: '0.5' } })
  expect(shared.max).toBe('1.5')
  fireEvent.change(shared, { target: { value: shared.max } })
  expect(first.currentTime).toBe(2)
  fireEvent.change(start, { target: { value: '2.5' } })
  expect(shared.disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Restore recorded starts' }))
  expect(shared.max).toBe('1')
  expect(first.currentTime).toBe(1)
})
