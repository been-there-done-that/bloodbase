import { createClient } from '@supabase/supabase-js'
import type { Database } from './database.types'

const supabase = createClient<Database>('http://127.0.0.1:8191', 'sb_publishable_demo')

async function echo(): Promise<string | null> {
  const { data, error } = await supabase.rpc('echo', { say: 'hello typed' })
  if (error) throw error
  return data
}

async function addOne(): Promise<number[] | null> {
  const { data, error } = await supabase.rpc('add_one_each', { arr: [1, 2, 3] })
  if (error) throw error
  return data
}

// @ts-expect-error say must be a string
const wrongArg = supabase.rpc('echo', { say: 123 })

export { echo, addOne, wrongArg }
