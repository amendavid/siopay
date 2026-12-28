import { describe, it, expect } from 'vitest'
import { decideCaptureStrategy, type CaptureStrategy } from '../capture-strategy'

const can = (...s: CaptureStrategy[]) => new Set(s)
const policy = (strategy: CaptureStrategy, is_enabled = true, allow_vendor_preference = false) => ({ strategy, is_enabled, allow_vendor_preference })

describe('decideCaptureStrategy', () => {
  it.each([
    ['direct enabled', can('direct', 'widget'), policy('direct'), null, 'direct'],
    ['direct disabled, widget possible → widget (FedaPay, unchanged)', can('direct', 'widget'), policy('direct', false), null, 'widget'],
    ['direct disabled, NO widget → not offered (decision of 24 Dec)', can('direct'), policy('direct', false), null, null],
    ['redirect disabled, no widget → not offered', can('redirect'), policy('redirect', false), null, null],
    ['direct disabled, redirect possible → not a way around the admin', can('direct', 'redirect'), policy('direct', false), null, null],
    ['widget policy, disabled → the widget is never restricted', can('direct', 'widget'), policy('widget', false), null, 'widget'],
    ['no policy, widget possible', can('direct', 'widget'), null, null, 'widget'],
    ['no policy, direct only → not offered', can('direct'), null, null, null],
    ['vendor preference ignored unless allowed', can('direct', 'widget'), policy('direct'), 'widget', 'direct'],
    ['vendor preference allowed', can('direct', 'widget'), policy('direct', true, true), 'widget', 'widget'],
  ])('%s', (_label, possible, p, preference, expected) => {
    expect(decideCaptureStrategy(possible, p, preference)).toBe(expected)
  })
})
