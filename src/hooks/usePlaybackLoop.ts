import { useEffect } from 'react'
import { useMachineStore } from '../store/useMachineStore'
import { stepAtTime } from '../engine/PathKinematics'

/**
 * Real-time playback loop: advances program time by frame time × speed, independent
 * of FPS, and applies the sample at that time. Runs only while isPlaying.
 */
export function usePlaybackLoop() {
  const isPlaying = useMachineStore(s => s.isPlaying)
  useEffect(() => {
    if (!isPlaying) return
    let raf = 0
    let lastNow = performance.now()
    const s0 = useMachineStore.getState()
    let time = s0.toolPath[s0.currentStep]?.t ?? 0

    const frame = (now: number) => {
      const s = useMachineStore.getState()
      if (!s.isPlaying || s.toolPath.length === 0) return
      const dt = Math.min((now - lastNow) / 1000, 0.25) // clamp after tab switches
      lastNow = now
      time += dt * s.playbackSpeed
      const last = s.toolPath.length - 1
      if (time >= s.toolPath[last].t) {
        s.applyStep(last)
        s.setIsPlaying(false)
        return
      }
      const step = stepAtTime(s.toolPath, time)
      if (step !== s.currentStep) s.applyStep(step)
      raf = requestAnimationFrame(frame)
    }
    raf = requestAnimationFrame(frame)
    return () => cancelAnimationFrame(raf)
  }, [isPlaying])
}
