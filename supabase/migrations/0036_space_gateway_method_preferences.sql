-- Préférence vendeur de stratégie de capture, par espace (décision d'Amen du
-- 9 déc. 2026). Table prévue, VIDE en V1 : elle n'est lue que si la politique
-- admin du couple l'autorise (gateway_method_policies.allow_vendor_preference).
-- Bornée par les capacités en base, comme la politique admin (clé étrangère
-- composite vers gateway_method_strategies).
--
-- cascade depuis spaces : une préférence n'a aucune valeur sans son espace et
-- ne porte aucun historique financier.

create table space_gateway_method_preferences (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references spaces(id) on delete cascade,
  gateway_code text not null,
  payment_method_id uuid not null,
  strategy text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (space_id, gateway_code, payment_method_id),
  foreign key (gateway_code, payment_method_id, strategy)
    references gateway_method_strategies (gateway_code, payment_method_id, strategy) on delete restrict
);

create trigger space_gateway_method_preferences_set_updated_at
  before update on space_gateway_method_preferences
  for each row
  execute function set_updated_at();

alter table space_gateway_method_preferences enable row level security;
revoke all on space_gateway_method_preferences from anon, authenticated;
grant select, insert, update, delete on space_gateway_method_preferences to service_role;
