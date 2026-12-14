-- Included by signature-registrar.sql with :att set: one sealed, claimed attempt.
INSERT INTO public.att SELECT :'att', gen_random_uuid(), gen_random_uuid(), NULL, sha256(convert_to(:'att','UTF8'));
INSERT INTO files.attachments (id,workspace_id,uploader_id,destination_kind,channel_id,original_filename,
 declared_mime,storage_provider,storage_object_key,envelope_version,dek_wrap_version)
 SELECT attachment,workspace,gen_random_uuid(),'channel',gen_random_uuid(),'fixture.txt',
 'text/plain','seaweedfs','fixture/'||name,1,2 FROM public.att WHERE name=:'att';
SET ROLE nchat_file_ingest;
UPDATE files.attachments SET scan_content_sha256=(SELECT digest FROM public.att WHERE name=:'att'), size_bytes=16,
 ciphertext_size_bytes=64, wrapped_dek=decode('01','hex'), kek_key_id='fixture',
 format_policy_version=1, status='pending_scan', uploaded_at=now()
 WHERE id=(SELECT attachment FROM public.att WHERE name=:'att');
RESET ROLE;
UPDATE files.scan_capacity_reservations SET reserved_until=clock_timestamp()-interval '1 second';
SET ROLE nchat_scan_worker;
UPDATE public.att SET claim=(SELECT scan_claim_token FROM files.claim_scans(1,330)) WHERE name=:'att';
RESET ROLE;
DO $$ BEGIN
 IF EXISTS (SELECT FROM public.att WHERE claim IS NULL) THEN RAISE EXCEPTION 'fixture attempt was not claimed'; END IF;
END $$;
