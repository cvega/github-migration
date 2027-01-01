import { X509Certificate } from "node:crypto";
import {
  type CacheProvider,
  generateServiceProviderMetadata,
  type Profile,
  SAML,
  ValidateInResponseTo,
} from "@node-saml/node-saml";
import { DOMParser } from "@xmldom/xmldom";
import { z } from "zod";

const SAML_CALLBACK_PATH = "/saml/acs";
const SAML_METADATA_PATH = "/saml/metadata";
export const SAML_REQUEST_LIFETIME_MS = 5 * 60 * 1000;

export function samlServiceProvider(origin: string) {
  return { entityId: origin + SAML_METADATA_PATH, acsUrl: origin + SAML_CALLBACK_PATH };
}

export function samlServiceProviderMetadata(origin: string): string {
  const { entityId, acsUrl } = samlServiceProvider(origin);
  return generateServiceProviderMetadata({
    issuer: entityId,
    callbackUrl: acsUrl,
    identifierFormat: null,
    wantAssertionsSigned: false,
  });
}

export type SubjectSelector = { nameIdFormat: string } | { attribute: string };

interface SamlProtocolConfig {
  origin: string;
  issuer: string;
  redirectUrl: string;
  certificates: readonly string[];
  subject: SubjectSelector;
}

export type AtomicCache = Required<CacheProvider>;

function httpsUrl(value: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash) {
    throw new Error("SAML requires an HTTPS URL without credentials or a fragment");
  }
  return url;
}

const confirmation = z.object({
  $: z.object({ Method: z.literal("urn:oasis:names:tc:SAML:2.0:cm:bearer") }),
  SubjectConfirmationData: z.tuple([
    z.object({
      $: z.object({
        Recipient: z.string(),
        InResponseTo: z.string().min(1),
        NotOnOrAfter: z.string().min(1),
      }),
    }),
  ]),
});

const verifiedAssertion = z.object({
  Subject: z.tuple([
    z.object({
      NameID: z
        .tuple([
          z.object({ _: z.string(), $: z.object({ Format: z.string().optional() }).optional() }),
        ])
        .optional(),
      SubjectConfirmation: z.tuple([confirmation]),
    }),
  ]),
  AuthnStatement: z
    .array(z.object({ $: z.object({ SessionNotOnOrAfter: z.string().optional() }) }))
    .optional(),
  AttributeStatement: z.array(z.object({ Attribute: z.array(z.unknown()) })).optional(),
});

const assertionAttribute = z.object({
  $: z.object({ Name: z.string() }),
  AttributeValue: z.tuple([
    z.union([
      z.string(),
      z.strictObject({ _: z.string(), $: z.record(z.string(), z.unknown()).optional() }),
    ]),
  ]),
});

function attributeSubject(attributes: unknown[], name: string): string | undefined {
  const matches = attributes.filter(
    (field) => z.object({ $: z.object({ Name: z.literal(name) }) }).safeParse(field).success,
  );
  if (matches.length !== 1) return undefined;
  const value = assertionAttribute.safeParse(matches[0]).data?.AttributeValue[0];
  return typeof value === "string" ? value : value?._;
}

function readSubject(profile: Profile, selector: SubjectSelector, callbackUrl: string) {
  const assertion = verifiedAssertion.parse(profile.getAssertion?.().Assertion);
  if (
    assertion.Subject[0].SubjectConfirmation[0].SubjectConfirmationData[0].$.Recipient !==
    callbackUrl
  ) {
    throw new Error("SAML recipient mismatch");
  }
  const value =
    "nameIdFormat" in selector
      ? assertion.Subject[0].NameID?.[0].$?.Format === selector.nameIdFormat &&
        assertion.Subject[0].NameID[0]._
      : attributeSubject(
          assertion.AttributeStatement?.flatMap((statement) => statement.Attribute) ?? [],
          selector.attribute,
        );
  if (typeof value !== "string" || !value.trim() || value.length > 1024) {
    throw new Error("Missing or ambiguous SAML subject");
  }
  const expiries =
    assertion.AuthnStatement?.flatMap(({ $ }) =>
      $.SessionNotOnOrAfter ? [Date.parse($.SessionNotOnOrAfter)] : [],
    ) ?? [];
  const sessionExpiresAt = expiries.length ? Math.min(...expiries) : null;
  if (
    sessionExpiresAt !== null &&
    (!Number.isFinite(sessionExpiresAt) || sessionExpiresAt <= Date.now())
  ) {
    throw new Error("SAML session has expired");
  }
  return { subject: value, sessionExpiresAt };
}

function requireDestination(response: string, callbackUrl: string): void {
  if (response.length > 256 * 1024) throw new Error("SAML response too large");
  const xml = Buffer.from(response, "base64").toString("utf8");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("SAML document declarations are forbidden");
  const reject = () => {
    throw new Error("Malformed SAML XML");
  };
  const root = new DOMParser({
    errorHandler: { warning: reject, error: reject, fatalError: reject },
  }).parseFromString(xml, "text/xml").documentElement;
  if (
    root.localName !== "Response" ||
    root.namespaceURI !== "urn:oasis:names:tc:SAML:2.0:protocol" ||
    root.getAttribute("Destination") !== callbackUrl
  ) {
    throw new Error("SAML response destination mismatch");
  }
}

/** The caller scopes the cache to its tested configuration and browser transaction. */
export function createSamlProtocol(settings: SamlProtocolConfig, cacheProvider: AtomicCache) {
  const origin = httpsUrl(settings.origin);
  if (origin.href !== `${origin.origin}/`)
    throw new Error("SAML requires a canonical HTTPS origin");
  const issuer = origin.origin + SAML_METADATA_PATH;
  const callbackUrl = origin.origin + SAML_CALLBACK_PATH;
  const certificates = settings.certificates.map((pem) => new X509Certificate(pem));
  const protocol = new SAML({
    issuer,
    audience: issuer,
    callbackUrl,
    entryPoint: httpsUrl(settings.redirectUrl).href,
    idpIssuer: settings.issuer,
    idpCert: (callback) => {
      const now = Date.now();
      const active = certificates.filter(
        (cert) => cert.validFromDate.getTime() <= now && now < cert.validToDate.getTime(),
      );
      if (active.length === 0) return callback(new Error("No current SAML signing certificate"));
      callback(
        null,
        active.map((cert) => cert.toString()),
      );
    },
    identifierFormat: "nameIdFormat" in settings.subject ? settings.subject.nameIdFormat : null,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: SAML_REQUEST_LIFETIME_MS,
    maxAssertionAgeMs: SAML_REQUEST_LIFETIME_MS,
    acceptedClockSkewMs: 30_000,
    rejectReplayedAssertions: true,
    wantAssertionsSigned: false,
    wantAuthnResponseSigned: false,
    cacheProvider,
  });
  return {
    metadata: () => protocol.generateServiceProviderMetadata(null, null),
    loginUrl: (state: string) => protocol.getAuthorizeUrlAsync(state, {}),
    async verifyResponse(response: string) {
      try {
        requireDestination(response, callbackUrl);
        const { profile, loggedOut } = await protocol.validatePostResponseAsync({
          SAMLResponse: response,
        });
        if (loggedOut || !profile || profile.issuer !== settings.issuer) throw new Error();
        return readSubject(profile, settings.subject, callbackUrl);
      } catch {
        throw new Error("SAML response rejected");
      }
    },
  };
}
