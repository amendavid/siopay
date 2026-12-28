'use client'

import { useActionState } from 'react'
import { Button } from '@/components/ui/button'
import { fieldClass, SAVED_AT_FORMAT, type GatewayKeysFormState } from './GatewayKeysForm'

interface FeexPayKeysFormProps {
  paymentLinkId: string
  savedAt: string | null
  action: (state: GatewayKeysFormState, formData: FormData) => Promise<GatewayKeysFormState>
}

/** FeexPay LIVE key and shop id of the test vendor. Write-only: the fields are never prefilled. */
export function FeexPayKeysForm({ paymentLinkId, savedAt, action }: FeexPayKeysFormProps) {
  const [state, formAction, pending] = useActionState(action, { error: null, savedAt: null })
  const lastSaved = state.savedAt ?? savedAt

  return (
    <form action={formAction} className="flex flex-col gap-4">
      <input type="hidden" name="link" value={paymentLinkId} />

      {lastSaved && <p className="text-sm text-ink-700">{`Clés FeexPay enregistrées le ${SAVED_AT_FORMAT.format(new Date(lastSaved))} (UTC).`}</p>}

      <label className="flex flex-col gap-1 text-sm text-ink-700">
        Clé API FeexPay
        <input name="apiKey" type="password" required autoComplete="off" className={fieldClass} />
      </label>

      <label className="flex flex-col gap-1 text-sm text-ink-700">
        Identifiant de boutique FeexPay
        <input name="shopId" type="text" required autoComplete="off" spellCheck={false} className={fieldClass} />
      </label>

      {state.error && (
        <p role="alert" className="text-sm text-danger-500">
          {state.error}
        </p>
      )}

      <Button type="submit" disabled={pending} className="bg-brand-500 text-white hover:bg-brand-600">
        Enregistrer les clés FeexPay
      </Button>
    </form>
  )
}
