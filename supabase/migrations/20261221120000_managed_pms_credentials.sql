BEGIN;
CREATE TABLE public.pms_property_credentials (
  pms_property_id uuid PRIMARY KEY REFERENCES public.pms_properties(id) ON DELETE CASCADE,
  installation_id uuid NOT NULL,
  integration_client_id uuid NOT NULL,
  integration_key_id uuid NOT NULL UNIQUE,
  vault_secret_id uuid NOT NULL UNIQUE,
  issued_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.pms_property_credentials ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pms_property_credentials FROM PUBLIC,anon,authenticated,service_role;

-- Provisioning is authenticated as the PMS provider, not the host. The
-- authoritative CRM mapping and PMS installation must already have been created.
CREATE FUNCTION public.store_managed_pms_key(
 p_property_id uuid,p_integration_id uuid,p_account_id uuid,p_external_account_id text,
 p_external_property_id text,p_installation_id uuid,p_client_id uuid,p_key_id uuid,
 p_issued_at timestamptz,p_api_key text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
DECLARE v_existing public.pms_property_credentials%ROWTYPE; v_secret uuid;
BEGIN
 IF p_api_key IS NULL OR p_api_key !~ '^rzi_[0-9a-f]{64}$' OR p_issued_at IS NULL
 OR p_issued_at>clock_timestamp()+interval '5 minutes'
 THEN RAISE EXCEPTION 'Invalid managed credential' USING ERRCODE='22023'; END IF;
 PERFORM 1 FROM public.pms_properties p JOIN public.pms_integrations i ON i.id=p.pms_integration_id AND i.account_id=p.account_id
 WHERE p.id=p_property_id AND i.id=p_integration_id AND i.account_id=p_account_id
   AND i.provider='rukiye_zara' AND i.status='connected' AND p.status='active'
   AND i.external_account_id=p_external_account_id AND p.external_property_id=p_external_property_id
   AND p.metadata->>'installation_id'=p_installation_id::text FOR UPDATE OF p;
 IF NOT FOUND THEN RAISE EXCEPTION 'Invalid managed property mapping' USING ERRCODE='42501'; END IF;
 SELECT * INTO v_existing FROM public.pms_property_credentials WHERE pms_property_id=p_property_id;
 IF FOUND THEN
   IF v_existing.issued_at>p_issued_at OR (v_existing.issued_at=p_issued_at AND v_existing.integration_key_id<>p_key_id)
   THEN RAISE EXCEPTION 'Stale managed credential' USING ERRCODE='22023'; END IF;
   IF v_existing.integration_key_id=p_key_id THEN
     IF v_existing.installation_id<>p_installation_id OR v_existing.integration_client_id<>p_client_id
       OR NOT EXISTS(SELECT 1 FROM vault.decrypted_secrets WHERE id=v_existing.vault_secret_id AND decrypted_secret=p_api_key)
     THEN RAISE EXCEPTION 'Managed credential conflict' USING ERRCODE='22023'; END IF;
     RETURN true;
   END IF;
   PERFORM vault.update_secret(v_existing.vault_secret_id,p_api_key);
   UPDATE public.pms_property_credentials SET installation_id=p_installation_id,integration_client_id=p_client_id,
     integration_key_id=p_key_id,issued_at=p_issued_at,updated_at=now() WHERE pms_property_id=p_property_id;
 ELSE
   v_secret:=vault.create_secret(p_api_key);
   INSERT INTO public.pms_property_credentials(pms_property_id,installation_id,integration_client_id,integration_key_id,vault_secret_id,issued_at)
   VALUES(p_property_id,p_installation_id,p_client_id,p_key_id,v_secret,p_issued_at);
 END IF;
 RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.store_managed_pms_key(uuid,uuid,uuid,text,text,uuid,uuid,uuid,timestamptz,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.store_managed_pms_key(uuid,uuid,uuid,text,text,uuid,uuid,uuid,timestamptz,text) TO service_role;

CREATE FUNCTION public.read_managed_pms_key(p_account_id uuid,p_integration_id uuid,p_external_account_id text,p_external_property_id text)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO '' AS $$
 SELECT s.decrypted_secret FROM public.pms_property_credentials c
 JOIN public.pms_properties p ON p.id=c.pms_property_id AND p.metadata->>'installation_id'=c.installation_id::text
 JOIN public.pms_integrations i ON i.id=p.pms_integration_id AND i.account_id=p.account_id
 JOIN vault.decrypted_secrets s ON s.id=c.vault_secret_id
 WHERE i.id=p_integration_id AND i.account_id=p_account_id AND i.provider='rukiye_zara'
   AND i.external_account_id=p_external_account_id AND p.external_property_id=p_external_property_id
   AND i.status='connected' AND p.status='active';
$$;
REVOKE ALL ON FUNCTION public.read_managed_pms_key(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.read_managed_pms_key(uuid,uuid,text,text) TO service_role;

-- Erase the consumer-side secret when its property credential is deleted.
CREATE FUNCTION public.delete_managed_pms_key_secret() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path TO '' AS $$
BEGIN DELETE FROM vault.secrets WHERE id=OLD.vault_secret_id; RETURN OLD; END $$;
REVOKE ALL ON FUNCTION public.delete_managed_pms_key_secret() FROM PUBLIC,anon,authenticated;
CREATE TRIGGER pms_property_credential_delete AFTER DELETE ON public.pms_property_credentials
FOR EACH ROW EXECUTE FUNCTION public.delete_managed_pms_key_secret();
COMMIT;
