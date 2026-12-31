-- =====================================================================
-- LedgerPOS: a public folder for the installers.
--
-- The code lives in a private repository, and files on a private
-- repository's releases can't be downloaded without signing in there. Tills
-- fetch updates and shops fetch installers from this folder instead.
--
-- Anyone with a file's address can download it; nobody can list the folder,
-- add to it or change it with the public key. Only the release-files server
-- function writes here, and only for this repository's release workflows.
-- Files are checked against the signed update notice by every till.
-- Re-runnable.
-- =====================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('downloads', 'downloads', true, 47185920, array['application/octet-stream'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;
