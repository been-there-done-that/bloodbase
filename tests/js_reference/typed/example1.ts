import { createClient } from '@supabase/supabase-js'
import type { Database } from './database.types'

const supabase = createClient<Database>('http://127.0.0.1:8191', 'sb_publishable_demo')

type Character = Database['zz_jsref_ts']['Tables']['characters']['Row']
type CountryInsert = Database['zz_jsref_ts']['Tables']['countries']['Insert']

async function firstCharacter(): Promise<Character | null> {
  const { data, error } = await supabase.from('characters').select('id, name').limit(1).maybeSingle()
  if (error) throw error
  return data
}

const country: CountryInsert = { name: 'Typedland', capital: 'Type City', population: 42 }
// @ts-expect-error population is a number, not a string
const bad: CountryInsert = { name: 'Bad', population: 'many' }

export { firstCharacter, country, bad }
