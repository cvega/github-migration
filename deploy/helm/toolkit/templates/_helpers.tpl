{{- define "toolkit.name" -}}
{{- printf "%s-toolkit" .Release.Name | trunc 53 | trimSuffix "-" -}}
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
