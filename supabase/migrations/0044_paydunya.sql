-- PayDunya (décisions d'Amen du 31 déc. 2026) : XOF, live, Bénin, Togo, Côte
-- d'Ivoire et Sénégal. Méthode 1 : la facture est créée, son token est notre
-- external_id, puis on capture. Additive : l'ancien code ne lit rien de ce qui
-- est ajouté ici.

-- 1. Ce qu'une passerelle demande ou propose, en données ----------------------

-- Nom de l'acheteur exigé par la capture (jamais stocké chez nous).
alter table gateways
  add column direct_requires_customer_name boolean not null default false;

-- Domaine de la page hébergée qui liste les moyens de paiement : elle sert
-- « Autre moyen de paiement » quand la passerelle n'a pas de widget. NULL =
-- pas de page hébergée (ex. FeexPay, dont la redirection part d'une méthode).
alter table gateway_strategies
  add column hosted_page_domain text check (hosted_page_domain <> ''),
  add constraint gateway_strategies_hosted_page_is_redirect
    check (hosted_page_domain is null or strategy = 'redirect');

-- Domaines connus des liens de paiement, par méthode (décision du 28 déc.) :
-- un autre domaine n'est pas bloqué, il laisse une ligne de journal.
alter table gateway_methods
  add column payment_link_domains text[] not null default '{}';

-- 2. Liens d'une tentative en redirection, pour la rouvrir --------------------
-- Réservée au serveur. cascade : un lien n'a aucune valeur sans sa tentative.
create table transaction_payment_links (
  id uuid primary key default gen_random_uuid(),
  transaction_id uuid not null unique references transactions(id) on delete cascade,
  url text not null check (url ~ '^https://'),
  mobile_url text check (mobile_url ~ '^https://'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger transaction_payment_links_set_updated_at
  before update on transaction_payment_links
  for each row
  execute function set_updated_at();

alter table transaction_payment_links enable row level security;
revoke all on transaction_payment_links from anon, authenticated;
grant select, insert, update, delete on transaction_payment_links to service_role;

-- 3. Référentiels --------------------------------------------------------------

-- Sénégal : 9 chiffres (même modèle que 0041). Vaut aussi pour Yas Sénégal
-- chez FedaPay : l'indicatif est désormais retiré et la longueur vérifiée.
update countries set phone_dial_code = '221', phone_number_length = 9 where code = 'SN';

insert into processors (code, name) values
  ('expresso', 'Expresso'),
  ('wizall', 'Wizall Money'),
  ('djamo', 'Djamo')
on conflict (code) do nothing;

insert into payment_methods (name, processor_code, country_code) values
  ('Expresso Sénégal', 'expresso', 'SN'),
  ('Wizall Money Sénégal', 'wizall', 'SN'),
  ('Djamo Sénégal', 'djamo', 'SN'),
  ('Djamo Côte d''Ivoire', 'djamo', 'CI')
on conflict (name) do nothing;

insert into gateways (code, name, is_active, direct_requires_customer_name) values ('paydunya', 'PayDunya', true, true)
on conflict (code) do nothing;

insert into gateway_strategies (gateway_code, strategy, initiation_mode, hosted_page_domain) values
  ('paydunya', 'direct', 'create_then_capture', null),
  ('paydunya', 'redirect', 'create_then_capture', 'payment.paydunya.com')
on conflict (gateway_code, strategy) do nothing;

-- 4. Méthodes : identifiant = valeur de « channels » ---------------------------
-- direct : l'acheteur confirme sur son téléphone. redirect : la capture rend un
-- lien (Wave, Djamo, Orange Sénégal), ou l'acheteur va sur la page de la
-- facture (Orange Côte d'Ivoire et Wizall : code OTP, jamais saisi chez nous).
create temporary table paydunya_methods (name text, code text, strategy text, domains text[]) on commit drop;
insert into paydunya_methods values
  ('MTN Mobile Money Bénin', 'mtn-benin', 'direct', '{}'),
  ('Moov Money Bénin', 'moov-benin', 'direct', '{}'),
  ('Celtiis Cash Bénin', 'celtiis-cash', 'direct', '{}'),
  ('TMoney Togo', 't-money-togo', 'direct', '{}'),
  ('Moov Money Togo', 'moov-togo', 'direct', '{}'),
  ('MTN Mobile Money Côte d''Ivoire', 'mtn-ci', 'direct', '{}'),
  ('Moov Money Côte d''Ivoire', 'moov-ci', 'direct', '{}'),
  ('Yas Sénégal', 'free-money-senegal', 'direct', '{}'),
  ('Expresso Sénégal', 'expresso-sn', 'direct', '{}'),
  ('Wave Sénégal', 'wave-senegal', 'redirect', '{pay.wave.com}'),
  ('Wave Côte d''Ivoire', 'wave-ci', 'redirect', '{pay.wave.com}'),
  ('Orange Money Sénégal', 'orange-money-senegal', 'redirect', '{app.paydunya.com,sugu.orange-sonatel.com}'),
  ('Djamo Sénégal', 'djamo-sn', 'redirect', '{p.djamo.com}'),
  ('Djamo Côte d''Ivoire', 'djamo-ci', 'redirect', '{p.djamo.com}'),
  ('Orange Money Côte d''Ivoire', 'orange-money-ci', 'redirect', '{payment.paydunya.com}'),
  ('Wizall Money Sénégal', 'wizall-senegal', 'redirect', '{payment.paydunya.com}');

insert into gateway_methods (gateway_code, payment_method_id, gateway_method_code, payment_link_domains)
select 'paydunya', pm.id, v.code, v.domains
from paydunya_methods v
join payment_methods pm on pm.name = v.name
on conflict (gateway_code, payment_method_id) do nothing;

-- Une méthode absente du référentiel disparaîtrait en silence de la jointure.
do $$
begin
  if (select count(*) from gateway_methods where gateway_code = 'paydunya') <> 16 then
    raise exception 'PayDunya: 16 methods expected in gateway_methods';
  end if;
end;
$$;

insert into gateway_method_strategies (gateway_code, payment_method_id, strategy)
select gm.gateway_code, gm.payment_method_id, v.strategy
from paydunya_methods v
join gateway_methods gm on gm.gateway_code = 'paydunya' and gm.gateway_method_code = v.code
on conflict (gateway_code, payment_method_id, strategy) do nothing;

-- Toute méthode inscrite est active, testée ou non ; MTN Bénin a été constatée
-- indisponible, elle est donc désactivée (réactivable sans migration).
insert into gateway_method_policies (gateway_code, payment_method_id, strategy, is_enabled, changed_by, change_reason)
select gm.gateway_code, gm.payment_method_id, v.strategy, v.code <> 'mtn-benin', 'migration 0044',
       case when v.code = 'mtn-benin'
         then 'indisponible chez PayDunya, constaté le 31 déc.'
         else 'Valeurs initiales : méthodes actives par défaut (décision d''Amen du 31 déc. 2026)'
       end
from paydunya_methods v
join gateway_methods gm on gm.gateway_code = 'paydunya' and gm.gateway_method_code = v.code
on conflict (gateway_code, payment_method_id) do nothing;
