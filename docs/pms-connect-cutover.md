# Rukiye Zara managed PMS Connect

Deploy with RukiyeZara/rukiye-zara PR #99. Apply CRM migration 102 before
deploying this code; apply cleanup 101 after replacement workers. Set
RZ_PMS_SSO_KEY_ID and RZ_PMS_SSO_SECRET to the existing SSO credentials.
RZ_PMS_API_BASE_URL must use HTTPS. Keep private provisioning and webhook
secrets. No global PMS data key is used. Reprovision existing enabled
installations from the PMS release script, then reconcile and verify events.
Do not expose the managed credential table or RPCs to browser roles.
