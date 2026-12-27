# Deployment handoff

Use the following for a **future, authorized cutover**, not to test against a live archive:

> Deploy the WhatsApp Archive kit on the specified new VM as `kamlesh`. Confirm the destination hostname, OS, disk, outbound connectivity and selected `--restore` or `--fresh` mode. Follow the package bootstrap and deployment instructions in `README.md`. Do not provision cloud resources or stop the source VM unless I have asked for that cutover.
>
> For restore, verify the final database and paired auth backups are in the selected Drive root and that the old writer is stopped. Run `sudo ./deploy.sh --restore` from the downloaded complete project. Never silently use a fresh database, baseline auth, or a dated snapshot when restoring the latest backup fails. For fresh, use `sudo ./deploy.sh --fresh` and report the new Drive root.
>
> Report the exit status, active units, application/WhatsApp readiness and private access URL. Use the target user's rclone configuration. Do not print OAuth tokens, WhatsApp keys, pairing QR data or passwords.
