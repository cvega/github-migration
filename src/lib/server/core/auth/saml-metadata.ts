import { X509Certificate } from "node:crypto";
import { DOMParser } from "@xmldom/xmldom";
import { publicSamlCertificate, samlSettings } from "./saml-settings";

const NS = "urn:oasis:names:tc:SAML:2.0:metadata";
const DSIG = "http://www.w3.org/2000/09/xmldsig#";
const PROTOCOL = "urn:oasis:names:tc:SAML:2.0:protocol";
const REDIRECT = "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect";

type MetadataOption = Pick<
  typeof samlSettings._output,
  "issuer" | "redirectUrl" | "certificates"
> & {
  signers: { fingerprint: string; expiresAt: string }[];
};

function directChildren(parent: Element, namespace: string, name: string): Element[] {
  return Array.from(parent.childNodes).filter(
    (node): node is Element =>
      node.nodeType === 1 &&
      (node as Element).namespaceURI === namespace &&
      (node as Element).localName === name,
  );
}

function signingCertificates(descriptor: Element): string[] {
  const keys = directChildren(descriptor, NS, "KeyDescriptor");
  const pems = keys
    .filter((key) => !key.getAttribute("use") || key.getAttribute("use") === "signing")
    .flatMap((key) => Array.from(key.getElementsByTagNameNS(DSIG, "X509Certificate")))
    .map((cert) => {
      const body = cert.textContent?.replace(/\s/g, "") ?? "";
      return publicSamlCertificate(
        `-----BEGIN CERTIFICATE-----\n${body}\n-----END CERTIFICATE-----`,
      );
    });
  return [...new Set(pems)];
}

export function previewSamlMetadata(xml: string): MetadataOption[] {
  if (Buffer.byteLength(xml) > 128 * 1024 || /<!DOCTYPE|<!ENTITY/i.test(xml)) {
    throw new Error("Unsupported SAML metadata");
  }
  const reject = () => {
    throw new Error("Malformed SAML metadata");
  };
  const document = new DOMParser({
    errorHandler: { warning: reject, error: reject, fatalError: reject },
  }).parseFromString(xml, "text/xml");
  const root = document.documentElement;
  if (
    !root ||
    root.namespaceURI !== NS ||
    !["EntityDescriptor", "EntitiesDescriptor"].includes(root.localName)
  ) {
    throw new Error("Expected SAML identity provider metadata");
  }
  const options = Array.from(document.getElementsByTagNameNS(NS, "IDPSSODescriptor")).flatMap(
    metadataOptions,
  );
  if (options.length > 50) throw new Error("Select an IdP from a smaller metadata document");
  if (!options.length) throw new Error("No supported SAML identity provider was found");
  return options;
}

function metadataOptions(descriptor: Element): MetadataOption[] {
  const entity = descriptor.parentNode as Element | null;
  if (entity?.namespaceURI !== NS || entity.localName !== "EntityDescriptor") return [];
  const issuer = entity.getAttribute("entityID");
  if (
    !issuer ||
    issuer.length > 1024 ||
    !descriptor.getAttribute("protocolSupportEnumeration")?.split(/\s+/).includes(PROTOCOL)
  )
    return [];
  const certificates = signingCertificates(descriptor);
  if (!certificates.length || certificates.length > 4) return [];
  const signers = certificates.map((pem) => {
    const certificate = new X509Certificate(pem);
    return {
      fingerprint: certificate.fingerprint256,
      expiresAt: certificate.validToDate.toISOString(),
    };
  });
  return directChildren(descriptor, NS, "SingleSignOnService").flatMap((endpoint) => {
    if (endpoint.getAttribute("Binding") !== REDIRECT) return [];
    const location = samlSettings.shape.redirectUrl.safeParse(endpoint.getAttribute("Location"));
    return location.success ? [{ issuer, redirectUrl: location.data, certificates, signers }] : [];
  });
}
