-- Normalisation des numéros de téléphone, côté serveur, avant tout appel à
-- une passerelle (décision d'Amen du 21 déc. 2026). Les règles sont des
-- DONNÉES, jamais du code : rien dans lib/ ne nomme un pays ni un indicatif.
--
-- Côté pays (countries) :
--   phone_dial_code             indicatif international sans « + » (retiré
--                               s'il est saisi : +229…, 00229…, 229…).
--   phone_number_length         longueur attendue du numéro national.
--   phone_legacy_number_length  longueur d'un ancien format encore saisi par
--   phone_legacy_prefix         les acheteurs, et le préfixe qui le complète
--                               (ajouté en arrière-plan).
-- NULL partout = pays sans règle connue : le numéro n'est pas réécrit.
--
-- Côté passerelle (gateways) :
--   direct_phone_keeps_national_prefix  la passerelle accepte, en collecte
--   directe, le numéro national complet (avec le préfixe du pays). À false,
--   le préfixe est retiré juste avant la requête à cette passerelle.

alter table countries
  add column phone_dial_code text check (phone_dial_code ~ '^[0-9]{1,4}$'),
  add column phone_number_length smallint check (phone_number_length between 4 and 15),
  add column phone_legacy_number_length smallint check (phone_legacy_number_length between 4 and 15),
  add column phone_legacy_prefix text check (phone_legacy_prefix ~ '^[0-9]{1,4}$'),
  -- Un ancien format n'a de sens qu'avec son préfixe, et inversement ; le
  -- préfixe ajouté doit redonner exactement la longueur attendue.
  add constraint countries_phone_legacy_consistent check (
    (phone_legacy_number_length is null and phone_legacy_prefix is null)
    or (
      phone_legacy_number_length is not null
      and phone_legacy_prefix is not null
      and phone_number_length is not null
      and phone_legacy_number_length + length(phone_legacy_prefix) = phone_number_length
    )
  );

alter table gateways
  add column direct_phone_keeps_national_prefix boolean not null default true;

-- Bénin : numéros à 10 chiffres depuis le 30 nov. 2024 ; un ancien numéro à
-- 8 chiffres reçoit le préfixe 01.
update countries
set phone_dial_code = '229',
    phone_number_length = 10,
    phone_legacy_number_length = 8,
    phone_legacy_prefix = '01'
where code = 'BJ';

-- FedaPay : accepte le préfixe 01 en collecte directe — hypothèse de départ,
-- à confirmer par l'erreur réelle affichée au prochain essai.
update gateways set direct_phone_keeps_national_prefix = true where code = 'fedapay';
