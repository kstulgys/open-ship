# Kubernetes

Run one Pod with a persistent volume: a StatefulSet with `replicas: 1`. A StatefulSet stops the old Pod before it starts the new one, so two Instances never write to the volume at the same time. Put the Instance config in a ConfigMap and the keys in a Secret. Create the GitHub App with `setup` on your computer (see [On your computer: `setup`](../configure.md#on-your-computer-setup)). Use the prebuilt image `ghcr.io/kstulgys/open-ship:<version>` (see [Prebuilt image](../hosting.md#prebuilt-image)), or an image that you build and push to your own registry.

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
          image: ghcr.io/kstulgys/open-ship:<version> # or <registry>/open-ship:<tag> from your own build
          ports: [{ containerPort: 3000 }]
          env:
            - { name: OPEN_SHIP_CONFIG, value: /config/open-ship.yml }
          envFrom:
            - secretRef: { name: open-ship } # ANTHROPIC_API_KEY, GITHUB_APP_PRIVATE_KEY, GITHUB_WEBHOOK_SECRET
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

Add a Service for port 3000 and an Ingress with TLS at the public URL.
