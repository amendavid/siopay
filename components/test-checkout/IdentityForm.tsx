'use client'

import { useActionState } from 'react'
import { Button } from '@/components/ui/button'

export interface IdentityFormState {
  error: string | null
}

type IdentityFormProps = {
  countries: { code: string; name: string }[]
  action: (state: IdentityFormState, formData: FormData) => Promise<IdentityFormState>
} & (
  | { paymentLinkId: string; edit?: undefined }
  /** Back to step 1 for the SAME session: phone and country only, prefilled. */
  | { paymentLinkId?: undefined; edit: { sessionId: string; phone: string; country: string } }
)

const fieldClass = 'w-full rounded-md border border-ink-300 bg-white px-3 py-2 text-ink-900 focus:border-brand-500 focus:outline-none'

/** Step 1 — who is paying. The session is created by the server action at the end of this step. */
export function IdentityForm({ paymentLinkId, edit, countries, action }: IdentityFormProps) {
  const [state, formAction, pending] = useActionState(action, { error: null })

  return (
    <form action={formAction} className="flex flex-col gap-4">
      {edit ? (
        <input type="hidden" name="session" value={edit.sessionId} />
      ) : (
        <>
          <input type="hidden" name="link" value={paymentLinkId} />
          <label className="flex flex-col gap-1 text-sm text-ink-700">
            E-mail
            <input name="email" type="email" required autoComplete="email" className={fieldClass} />
          </label>
        </>
      )}

      <label className="flex flex-col gap-1 text-sm text-ink-700">
        Téléphone (numéro Mobile Money)
        <input name="phone" type="tel" required autoComplete="tel" inputMode="tel" defaultValue={edit?.phone} className={fieldClass} />
      </label>

      <label className="flex flex-col gap-1 text-sm text-ink-700">
        Pays
        <select name="country" required defaultValue={edit?.country ?? ''} className={fieldClass}>
          <option value="" disabled>
            Choisir
          </option>
          {countries.map((country) => (
            <option key={country.code} value={country.code}>
              {country.name}
            </option>
          ))}
        </select>
      </label>

      {state.error && (
        <p role="alert" className="text-sm text-danger-500">
          {state.error}
        </p>
      )}

      <Button type="submit" disabled={pending} className="bg-brand-500 text-white hover:bg-brand-600">
        {edit ? 'Revenir au paiement' : 'Continuer'}
      </Button>
    </form>
  )
}
