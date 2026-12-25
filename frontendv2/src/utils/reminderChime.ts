let context: AudioContext | null = null

/**
 * Browsers allow sound only from a click or tap on, so call this when the
 * person starts the timer.
 */
export function prepareReminderChime(): void {
  try {
    context ??= new AudioContext()
    void context.resume().catch(() => {})
  } catch (error) {
    console.warn('No sound for practice reminders:', error)
  }
}

/** Two soft bell tones, made in the browser so that no file has to load. */
export async function playReminderChime(): Promise<void> {
  prepareReminderChime()
  // Tones for a paused context would all sound at once later
  await new Promise(resolve => setTimeout(resolve, 100))
  if (context?.state !== 'running') throw new Error('Sound is not allowed yet')

  const tones = [
    { frequency: 660, delay: 0 },
    { frequency: 880, delay: 0.25 },
  ]
  for (const { frequency, delay } of tones) {
    const start = context.currentTime + delay
    const volume = context.createGain()
    volume.gain.setValueAtTime(0.0001, start)
    volume.gain.exponentialRampToValueAtTime(0.2, start + 0.02)
    volume.gain.exponentialRampToValueAtTime(0.0001, start + 1.2)
    volume.connect(context.destination)

    const tone = context.createOscillator()
    tone.frequency.value = frequency
    tone.connect(volume)
    tone.start(start)
    tone.stop(start + 1.2)
  }
}
