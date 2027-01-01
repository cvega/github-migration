{{- define "toolkit.name" -}}
{{- if not (regexMatch "^[a-z][a-z0-9-]{0,44}$" .Release.Name) -}}
{{- fail "release name must start with a letter, use lowercase letters, digits or hyphens, and be at most 45 characters" -}}
{{- end -}}
{{- printf "%s-toolkit" .Release.Name -}}
{{- end -}}

{{- define "toolkit.selector" -}}
app.kubernetes.io/name: toolkit
app.kubernetes.io/instance: {{ .Release.Name | quote }}
{{- end -}}

{{- define "toolkit.image" -}}
{{- if not (regexMatch "^[^[:space:]@]+@sha256:[a-f0-9]{64}$" .) -}}
{{- fail "dashboard.image and analyzer.image must be registry image references pinned by sha256 digest" -}}
{{- end -}}
{{- . | quote -}}
{{- end -}}

{{- define "toolkit.environment" -}}
{{- if or .configMap .secret }}
envFrom:
  {{- with .configMap }}
  - configMapRef:
      name: {{ . | quote }}
  {{- end }}
  {{- with .secret }}
  - secretRef:
      name: {{ . | quote }}
  {{- end }}
{{- end }}
{{- end -}}

{{- define "toolkit.fileMounts" -}}
{{- if .container.files.secret }}
- name: {{ .name }}-secret-files
  mountPath: /run/toolkit/secrets
  readOnly: true
{{- end }}
{{- if .container.files.configMap }}
- name: {{ .name }}-config-files
  mountPath: /run/toolkit/config
  readOnly: true
{{- end }}
{{- end -}}

{{- define "toolkit.fileVolumes" -}}
{{- if .container.files.secret }}
- name: {{ .name }}-secret-files
  secret:
    secretName: {{ .container.files.secret | quote }}
{{- end }}
{{- if .container.files.configMap }}
- name: {{ .name }}-config-files
  configMap:
    name: {{ .container.files.configMap | quote }}
{{- end }}
{{- end -}}
