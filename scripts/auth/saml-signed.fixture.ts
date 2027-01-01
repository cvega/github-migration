import { generateKeyPairSync } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import forge from "node-forge";
import { SignedXml } from "xml-crypto";

export function fixtureSigner() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const certificate = forge.pki.createCertificate();
  certificate.publicKey = forge.pki.publicKeyFromPem(publicKey);
  certificate.serialNumber = crypto.randomUUID().replaceAll("-", "");
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 60 * 60_000);
  const name = [{ name: "commonName", value: "toolkit-saml-test" }];
  certificate.setSubject(name);
  certificate.setIssuer(name);
  certificate.sign(forge.pki.privateKeyFromPem(privateKey), forge.md.sha256.create());
  return { key: privateKey, certificate: forge.pki.certificateToPem(certificate) };
}

export function loginRequest(location: string | null) {
  const query = new URL(location ?? "").searchParams;
  const state = query.get("RelayState");
  const payload = query.get("SAMLRequest");
  if (!state || !payload) throw new Error("Missing synthetic login request");
  const requestId = /\bID="([^"]+)"/.exec(
    inflateRawSync(Buffer.from(payload, "base64")).toString(),
  )?.[1];
  if (!requestId) throw new Error("Missing synthetic request ID");
  return { state, requestId };
}

function sign(xml: string, id: string, key: string): string {
  const signer = new SignedXml({
    privateKey: key,
    signatureAlgorithm: "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
    canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
  });
  signer.addReference({
    xpath: `//*[@ID='${id}']`,
    transforms: [
      "http://www.w3.org/2000/09/xmldsig#enveloped-signature",
      "http://www.w3.org/2001/10/xml-exc-c14n#",
    ],
    digestAlgorithm: "http://www.w3.org/2001/04/xmlenc#sha256",
  });
  signer.computeSignature(xml);
  return signer.getSignedXml();
}

export function signedFixture(input: {
  origin: string;
  issuer: string;
  requestId: string;
  key: string;
  subject: string;
  mode?: "response" | "assertion";
  destination?: string;
  duplicateNameId?: boolean;
}) {
  const assertionId = `_${crypto.randomUUID()}`;
  const responseId = `_${crypto.randomUUID()}`;
  const now = new Date().toISOString();
  const until = new Date(Date.now() + 60_000).toISOString();
  const callback = `${input.origin}/saml/acs`;
  const audience = `${input.origin}/saml/metadata`;
  const name = `<saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress">${input.subject}</saml:NameID>`;
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${assertionId}" Version="2.0" IssueInstant="${now}"><saml:Issuer>${input.issuer}</saml:Issuer><saml:Subject>${name}${input.duplicateNameId ? name : ""}<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData NotOnOrAfter="${until}" Recipient="${callback}" InResponseTo="${input.requestId}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotOnOrAfter="${until}"><saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions></saml:Assertion>`;
  const embedded = input.mode === "response" ? assertion : sign(assertion, assertionId, input.key);
  const response = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" ID="${responseId}" Version="2.0" InResponseTo="${input.requestId}" Destination="${input.destination ?? callback}"><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${embedded}</samlp:Response>`;
  return Buffer.from(
    input.mode === "response" ? sign(response, responseId, input.key) : response,
  ).toString("base64");
}
