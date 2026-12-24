export interface MetronomePattern {
  id: string
  name: string
  beats: number
  value: number
  description: string
  category: string
  difficulty: 'beginner' | 'intermediate' | 'advanced'
  pattern: {
    accent: boolean[]
    click: boolean[]
    woodblock: boolean[]
    shaker: boolean[]
    triangle: boolean[]
  }
}
