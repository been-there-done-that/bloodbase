import { createClient } from '@supabase/supabase-js'
import type { Database } from './database.types'

const supabase = createClient<Database>('http://127.0.0.1:8191', 'sb_publishable_demo', {
  db: { schema: 'zz_jsref_ts' },
})

async function updateCountry(): Promise<string | null> {
  const { data, error } = await supabase
    .from('countries')
    .update({ capital: 'Typed City' })
    .eq('id', 1)
    .select('id, capital')
    .maybeSingle()
  if (error) throw error
  return data?.capital ?? null
}

async function instruments(): Promise<number[]> {
  const { data, error } = await supabase.from('instruments').select('id, name').eq('name', 'flute')
  if (error) throw error
  return (data ?? []).map(row => row.id)
}

// @ts-expect-error no such column in the generated row type
const wrongColumn = supabase.from('characters').update({ does_not_exist: 1 })

export { updateCountry, instruments, wrongColumn }
