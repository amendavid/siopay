import type { Database as Generated } from './types'

/**
 * TEMPORARY — schema of migrations 0040 and 0041, written but not applied yet,
 * so `supabase gen types` cannot know them. types.ts itself is generated and
 * never edited by hand: once the migrations are applied on the preview branch,
 * regenerate it, delete this file and import Database from './types' again in
 * client.ts. Type-checking then compares the code to the real schema.
 */
type Public = Generated['public']
type Tables = Public['Tables']
type Transactions = Tables['transactions']
type Gateways = Tables['gateways']

type PendingTables = {
  gateway_strategies: {
    Row: { created_at: string; gateway_code: string; id: string; initiation_mode: string; strategy: string; updated_at: string }
    ComputedFields: never
    Insert: { created_at?: string; gateway_code: string; id?: string; initiation_mode: string; strategy: string; updated_at?: string }
    Update: { created_at?: string; gateway_code?: string; id?: string; initiation_mode?: string; strategy?: string; updated_at?: string }
    Relationships: []
  }
  gateways: Omit<Gateways, 'Row' | 'Insert' | 'Update'> & {
    Row: Gateways['Row'] & { direct_phone_includes_dial_code: boolean }
    Insert: Gateways['Insert'] & { direct_phone_includes_dial_code?: boolean }
    Update: Gateways['Update'] & { direct_phone_includes_dial_code?: boolean }
  }
  transactions: Omit<Transactions, 'Row' | 'Insert' | 'Update'> & {
    Row: Omit<Transactions['Row'], 'external_id'> & { external_id: string | null; initiation_mode: string }
    Insert: Omit<Transactions['Insert'], 'external_id'> & { external_id?: string | null; initiation_mode?: string }
    Update: Omit<Transactions['Update'], 'external_id'> & { external_id?: string | null; initiation_mode?: string }
  }
}

export type Database = Omit<Generated, 'public'> & {
  public: Omit<Public, 'Tables'> & { Tables: Omit<Tables, keyof PendingTables> & PendingTables }
}
