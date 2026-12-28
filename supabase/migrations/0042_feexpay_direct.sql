-- FeexPay, capture directe (décisions d'Amen des 24 et 28 déc. 2026).
--
-- Un seul appel (single_call), pas de widget. 6 méthodes inscrites, toutes
-- ACTIVES par défaut, testées ou non (décision du 28 déc., qui remplace la
-- décision 26) : seule MTN Bénin est prouvée par un vrai paiement (24 déc.),
-- le webhook ou le polling tranchent quelle que soit la méthode. En désactiver
-- une est un choix de politique, sans migration.
--
-- Non inscrites ici : Moov Côte d'Ivoire, Yas Sénégal, Wave et Orange (Sénégal
-- et Côte d'Ivoire), qui passent par une redirection (tranche 2 de S5) ; Coris
-- et BMO (code OTP saisi chez nous, sans redirection possible).

insert into gateways (code, name, is_active) values ('feexpay', 'FeexPay', true)
on conflict (code) do nothing;

-- Numéro attendu avec l'indicatif (prouvé : sans lui, la demande est acceptée
-- puis échoue avec PAYER_NOT_FOUND), préfixe national compris.
update gateways
set direct_phone_includes_dial_code = true,
    direct_phone_keeps_national_prefix = true
where code = 'feexpay';

insert into gateway_strategies (gateway_code, strategy, initiation_mode)
values ('feexpay', 'direct', 'single_call')
on conflict (gateway_code, strategy) do nothing;

-- Identifiant = dernier segment de l'endpoint « requesttopay/{identifiant} ».
insert into gateway_methods (gateway_code, payment_method_id, gateway_method_code)
select 'feexpay', pm.id, v.code
from (values
  ('MTN Mobile Money Bénin', 'mtn'),
  ('Moov Money Bénin', 'moov'),
  ('Celtiis Cash Bénin', 'celtiis_bj'),
  ('TMoney Togo', 'togocom_tg'),
  ('Moov Money Togo', 'moov_tg'),
  ('MTN Mobile Money Côte d''Ivoire', 'mtn_ci')
) as v(name, code)
join payment_methods pm on pm.name = v.name
on conflict (gateway_code, payment_method_id) do nothing;

-- Une méthode absente du référentiel disparaîtrait en silence de la jointure.
do $$
begin
  if (select count(*) from gateway_methods where gateway_code = 'feexpay') <> 6 then
    raise exception 'FeexPay: 6 methods expected in gateway_methods';
  end if;
end;
$$;

insert into gateway_method_strategies (gateway_code, payment_method_id, strategy)
select gm.gateway_code, gm.payment_method_id, 'direct'
from gateway_methods gm
where gm.gateway_code = 'feexpay'
on conflict (gateway_code, payment_method_id, strategy) do nothing;

insert into gateway_method_policies (gateway_code, payment_method_id, strategy, is_enabled, changed_by, change_reason)
select gm.gateway_code, gm.payment_method_id, 'direct', true,
       'migration 0042', 'Valeurs initiales : méthodes actives par défaut (décision d''Amen du 28 déc. 2026)'
from gateway_methods gm
where gm.gateway_code = 'feexpay'
on conflict (gateway_code, payment_method_id) do nothing;
