let context: AudioContext | null = null

/** Two soft bell tones, made in the browser so that no file has to load. */
export async function playReminderChime(): Promise<void> {
  context ??= new AudioContext()
  // Browsers pause sound until the person has used the page
  await context.resume()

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
