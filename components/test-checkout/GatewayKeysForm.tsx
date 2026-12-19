'use client'

import { useActionState } from 'react'
import { Button } from '@/components/ui/button'

export interface GatewayKeysFormState {
  error: string | null
  /** Save time only: the keys never come back to the browser. */
  savedAt: string | null
}

interface GatewayKeysFormProps {
  paymentLinkId: string
  savedAt: string | null
  action: (state: GatewayKeysFormState, formData: FormData) => Promise<GatewayKeysFormState>
}

const fieldClass = 'w-full rounded-md border border-ink-300 bg-white px-3 py-2 text-ink-900 focus:border-brand-500 focus:outline-none'

// Fixed time zone: the same text on the server render and in the browser.
const SAVED_AT_FORMAT = new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' })

/** FedaPay keys of the test vendor (S4 test page). Write-only: the fields are never prefilled. */
export function GatewayKeysForm({ paymentLinkId, savedAt, action }: GatewayKeysFormProps) {
  const [state, formAction, pending] = useActionState(action, { error: null, savedAt: null })
  const lastSaved = state.savedAt ?? savedAt

  return (
    <form action={formAction} className="flex flex-col gap-4">
      <input type="hidden" name="link" value={paymentLinkId} />

      <p className="text-sm text-ink-700">
        {lastSaved ? `Clés enregistrées le ${SAVED_AT_FORMAT.format(new Date(lastSaved))} (UTC).` : 'Aucune clé enregistrée.'}
      </p>

      <label className="flex flex-col gap-1 text-sm text-ink-700">
        Clé publique FedaPay
        <input name="publicKey" type="text" required autoComplete="off" spellCheck={false} className={fieldClass} />
      </label>

      <label className="flex flex-col gap-1 text-sm text-ink-700">
        Clé secrète FedaPay
        <input name="secretKey" type="password" required autoComplete="off" className={fieldClass} />
      </label>

      <label className="flex flex-col gap-1 text-sm text-ink-700">
        Environnement
        <select name="environment" required defaultValue="" className={fieldClass}>
          <option value="" disabled>
            Choisir
          </option>
          <option value="sandbox">sandbox</option>
          <option value="live">live</option>
        </select>
      </label>

      {state.error && (
        <p role="alert" className="text-sm text-danger-500">
          {state.error}
        </p>
      )}

      <Button type="submit" disabled={pending} className="bg-brand-500 text-white hover:bg-brand-600">
        Enregistrer les clés
      </Button>
    </form>
  )
}
