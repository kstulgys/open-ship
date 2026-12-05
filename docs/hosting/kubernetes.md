# Kubernetes

Run one Pod with a persistent volume: a StatefulSet with `replicas: 1`. A StatefulSet stops the old Pod before it starts the new one. So two Instances never write to the volume at the same time (see [Run one replica only](../hosting.md#run-one-replica-only)). This repository does not test Kubernetes. The steps use the prebuilt image (see [Prebuilt image](../hosting.md#prebuilt-image)). An image that you build and push to your own registry also works.

1. Create the GitHub App with `setup` on your computer. Give it the public URL that the Ingress of step 5 will have (see [On your computer: `setup`](../configure.md#on-your-computer-setup)). In the Instance config, replace `private_key_file` with `private_key_env: GITHUB_APP_PRIVATE_KEY`. Replace `webhook_secret_file` with `webhook_secret_env: GITHUB_WEBHOOK_SECRET`, as [The GitHub App on an Instance stack](../hosting.md#the-github-app-on-an-instance-stack) shows.

2. Put the keys in a Secret, with the model API key:

   ```sh
   kubectl create secret generic open-ship \
     --from-literal=ANTHROPIC_API_KEY=<key> \
     --from-file=GITHUB_APP_PRIVATE_KEY=data/github-app/private-key.pem \
     --from-file=GITHUB_WEBHOOK_SECRET=data/github-app/webhook-secret
   ```

3. Put the Instance config in a ConfigMap. Set `data_dir: /data` in it, so that the data folder is the volume:

   ```sh
   kubectl create configmap open-ship --from-file=open-ship.yml
   ```

4. Apply the StatefulSet:

   ```yaml
   apiVersion: apps/v1
   kind: StatefulSet
   metadata:
     name: open-ship
   spec:
     replicas: 1 # One replica only. See "Run one replica only".
     serviceName: open-ship
     selector:
       matchLabels: { app: open-ship }
     template:
       metadata:
         labels: { app: open-ship }
       spec:
         securityContext:
           runAsNonRoot: true
           runAsUser: 1000
           fsGroup: 1000
         containers:
           - name: open-ship
             image: ghcr.io/kstulgys/open-ship:0.5.0
             ports: [{ containerPort: 3000 }]
             env:
               - { name: OPEN_SHIP_CONFIG, value: /config/open-ship.yml }
             envFrom:
               - secretRef: { name: open-ship } # ANTHROPIC_API_KEY, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET
             readinessProbe:
               httpGet: { path: /healthz, port: 3000 }
             securityContext:
               readOnlyRootFilesystem: true
               allowPrivilegeEscalation: false
             volumeMounts:
               - { name: data, mountPath: /data }
               - { name: config, mountPath: /config, readOnly: true }
         volumes:
           - name: config
             configMap: { name: open-ship } # key: open-ship.yml
     volumeClaimTemplates:
       - metadata:
           name: data
         spec:
           accessModes: [ReadWriteOnce]
           resources:
             requests: { storage: 1Gi }
   ```

   **Done when:** `kubectl get pods` shows `open-ship-0` as `Running`, and `kubectl logs open-ship-0` shows `Open Ship listening on`.

5. Add a Service for port 3000, and an Ingress with TLS at the public URL of step 1.

   **Done when:** `curl <public URL>/healthz` answers `{"status":"ok"}`.

To change the Instance config, update the ConfigMap or the Secret. Then restart the Pod with `kubectl rollout restart statefulset open-ship`. To deploy a new release, read its release notes, change the tag in `image`, and apply the StatefulSet again. The Pod has no Docker daemon, so the Steward needs a Sandbox off the cluster (see [Remote Sandboxes](../steward/remote-sandboxes.md)). To back up the volume, see [On Kubernetes](backup.md#on-kubernetes).
