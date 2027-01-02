'use client'

import { useActionState } from 'react'
import { Button } from '@/components/ui/button'
import { fieldClass, SAVED_AT_FORMAT, type GatewayKeysFormState } from './GatewayKeysForm'

interface PayDunyaKeysFormProps {
  paymentLinkId: string
  savedAt: string | null
  /** Characters of the stored keys; null when they cannot be read here. */
  wellFormed: boolean | null
  action: (state: GatewayKeysFormState, formData: FormData) => Promise<GatewayKeysFormState>
}

const FIELDS = [
  { name: 'masterKey', label: 'Clé principale PayDunya' },
  { name: 'privateKey', label: 'Clé privée PayDunya' },
  { name: 'token', label: 'Token PayDunya' },
] as const

/** The three PayDunya LIVE keys of the test vendor. Write-only: the fields are never prefilled. */
export function PayDunyaKeysForm({ paymentLinkId, savedAt, wellFormed, action }: PayDunyaKeysFormProps) {
  const [state, formAction, pending] = useActionState(action, { error: null, savedAt: null })
  const lastSaved = state.savedAt ?? savedAt

  return (
    <form action={formAction} className="flex flex-col gap-4">
      <input type="hidden" name="link" value={paymentLinkId} />

      {lastSaved && <p className="text-sm text-ink-700">{`Clés PayDunya enregistrées le ${SAVED_AT_FORMAT.format(new Date(lastSaved))} (UTC).`}</p>}
      {savedAt && !state.savedAt && (
        <p className="text-sm text-ink-700">
          Format des clés enregistrées : {wellFormed === null ? 'illisible sur ce déploiement' : wellFormed ? 'conforme' : 'non conforme'}.
        </p>
      )}

      {FIELDS.map(({ name, label }) => (
        <label key={name} className="flex flex-col gap-1 text-sm text-ink-700">
          {label}
          <input name={name} type="password" required autoComplete="off" className={fieldClass} />
        </label>
      ))}

      {state.error && (
        <p role="alert" className="text-sm text-danger-500">
          {state.error}
        </p>
      )}

      <Button type="submit" disabled={pending} className="bg-brand-500 text-white hover:bg-brand-600">
        Enregistrer les clés PayDunya
      </Button>
    </form>
  )
}
