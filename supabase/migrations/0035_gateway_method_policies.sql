-- Politique admin de capture (choix opérationnel, modifiable à chaud sans
-- migration) — décision d'Amen du 9 déc. 2026.
--
-- Bornée par les capacités EN BASE : la clé étrangère composite vers
-- gateway_method_strategies refuse toute stratégie non possible pour le
-- couple (ex. direct sur une méthode indirecte).
--
-- is_enabled = false ne bloque que la capture directe : le widget n'est
-- jamais restreint (lib/payments/capture-strategy.ts).
-- allow_vendor_preference : la préférence vendeur (0036) n'est lue que si
-- l'admin l'autorise ici.
--
-- changed_by / change_reason : saisies du changement EN COURS (qui, motif
-- facultatif). Le trigger les recopie dans le journal puis les remet à null,
-- pour qu'un changement suivant ne réutilise jamais le « qui » ou le motif du
-- précédent. Sans changed_by, le journal retient le rôle Postgres.

create table gateway_method_policies (
  id uuid primary key default gen_random_uuid(),
  gateway_code text not null,
  payment_method_id uuid not null,
  strategy text not null,
  is_enabled boolean not null default true,
  allow_vendor_preference boolean not null default false,
  changed_by text,
  change_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (gateway_code, payment_method_id),
  foreign key (gateway_code, payment_method_id, strategy)
    references gateway_method_strategies (gateway_code, payment_method_id, strategy) on delete restrict
);

create trigger gateway_method_policies_set_updated_at
  before update on gateway_method_policies
  for each row
  execute function set_updated_at();

-- Journal append-only : pas de clé étrangère vers la politique, pour que
-- l'historique survive à sa suppression (elle y est journalisée aussi).
create table gateway_method_policy_changes (
  id uuid primary key default gen_random_uuid(),
  policy_id uuid not null,
  gateway_code text not null,
  payment_method_id uuid not null,
  operation text not null check (operation in ('insert', 'update', 'delete')),
  old_strategy text,
  new_strategy text,
  old_is_enabled boolean,
  new_is_enabled boolean,
  old_allow_vendor_preference boolean,
  new_allow_vendor_preference boolean,
  changed_by text not null,
  change_reason text,
  changed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create index gateway_method_policy_changes_policy_id_idx on gateway_method_policy_changes (policy_id, changed_at);

create or replace function log_gateway_method_policy_change()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'DELETE' then
    insert into gateway_method_policy_changes (
      policy_id, gateway_code, payment_method_id, operation,
      old_strategy, old_is_enabled, old_allow_vendor_preference, changed_by
    ) values (
      old.id, old.gateway_code, old.payment_method_id, 'delete',
      old.strategy, old.is_enabled, old.allow_vendor_preference, current_user
    );
    return old;
  end if;

  -- Une mise à jour qui ne change ni la stratégie, ni l'activation, ni
  -- l'autorisation vendeur n'est pas un changement de politique.
  if tg_op = 'UPDATE'
     and new.strategy is not distinct from old.strategy
     and new.is_enabled is not distinct from old.is_enabled
     and new.allow_vendor_preference is not distinct from old.allow_vendor_preference then
    new.changed_by := null;
    new.change_reason := null;
    return new;
  end if;

  insert into gateway_method_policy_changes (
    policy_id, gateway_code, payment_method_id, operation,
    old_strategy, new_strategy,
    old_is_enabled, new_is_enabled,
    old_allow_vendor_preference, new_allow_vendor_preference,
    changed_by, change_reason
  ) values (
    new.id, new.gateway_code, new.payment_method_id, lower(tg_op),
    case when tg_op = 'UPDATE' then old.strategy end, new.strategy,
    case when tg_op = 'UPDATE' then old.is_enabled end, new.is_enabled,
    case when tg_op = 'UPDATE' then old.allow_vendor_preference end, new.allow_vendor_preference,
    coalesce(nullif(new.changed_by, ''), current_user), nullif(new.change_reason, '')
  );
  new.changed_by := null;
  new.change_reason := null;
  return new;
end;
$$;

create trigger gateway_method_policies_log_change
  before insert or update or delete on gateway_method_policies
  for each row
  execute function log_gateway_method_policy_change();

alter table gateway_method_policies enable row level security;
alter table gateway_method_policy_changes enable row level security;
revoke all on gateway_method_policies, gateway_method_policy_changes from anon, authenticated;
grant select, insert, update, delete on gateway_method_policies to service_role;
-- Journal : lecture et ajout seulement, jamais réécrit ni effacé.
grant select, insert on gateway_method_policy_changes to service_role;
revoke update, delete, truncate on gateway_method_policy_changes from service_role;

-- Valeurs initiales : les 7 méthodes FedaPay à capture directe, en direct, activées.
insert into gateway_method_policies (gateway_code, payment_method_id, strategy, is_enabled, changed_by, change_reason)
select gm.gateway_code, gm.payment_method_id, 'direct', true,
       'migration 0035', 'Valeurs initiales (décision d''Amen du 9 déc. 2026)'
from gateway_methods gm
where gm.gateway_code = 'fedapay'
on conflict (gateway_code, payment_method_id) do nothing;
