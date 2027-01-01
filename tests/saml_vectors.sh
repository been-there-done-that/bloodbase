#!/bin/sh
# Regenerates the SAML test vectors using xmlsec1 in a throw-away Alpine container.
# Test-only keys and certificates are generated inside the container and their private
# halves never leave it; only certificates and signed XML land in tests/saml/.
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
OUT="$ROOT/tests/saml"
mkdir -p "$OUT"

docker run --rm -i -e OWNER="$(id -u):$(id -g)" -v "$OUT:/w" alpine:edge sh -s <<'INNER'
set -eu
apk add --no-cache xmlsec openssl >/dev/null 2>&1
cd /w
K=/tmp/k
mkdir -p "$K"

# Keys and self-signed certificates (DER is what the Blood tests pass as trusted certs).
openssl genrsa -out "$K/rsa.key" 2048 >/dev/null 2>&1
openssl req -x509 -new -key "$K/rsa.key" -out "$K/rsa.crt" -days 3650 -nodes -subj "/CN=test-idp-rsa" -sha256 >/dev/null 2>&1
openssl x509 -in "$K/rsa.crt" -outform DER -out rsa.der

openssl genrsa -out "$K/rsa2.key" 2048 >/dev/null 2>&1
openssl req -x509 -new -key "$K/rsa2.key" -out "$K/rsa2.crt" -days 3650 -nodes -subj "/CN=other-rsa" -sha256 >/dev/null 2>&1
openssl x509 -in "$K/rsa2.crt" -outform DER -out rsa2.der

openssl genrsa -out "$K/rsa1024.key" 1024 >/dev/null 2>&1
openssl req -x509 -new -key "$K/rsa1024.key" -out "$K/rsa1024.crt" -days 3650 -nodes -subj "/CN=weak-rsa" -sha256 >/dev/null 2>&1
openssl x509 -in "$K/rsa1024.crt" -outform DER -out rsa1024.der

openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$K/ec.key" >/dev/null 2>&1
openssl req -x509 -new -key "$K/ec.key" -out "$K/ec.crt" -days 3650 -nodes -subj "/CN=test-idp-ec" -sha256 >/dev/null 2>&1
openssl x509 -in "$K/ec.crt" -outform DER -out ec.der

# ---------- standalone signed Assertions (signature / c14n vectors) ----------
write_sig_block() {
  # $1 output file, $2 id, $3 sig alg, $4 digest alg, $5 prefix list or empty
  : "$1" "$2" "$3" "$4" "$5"
}

cat > /tmp/assert_default.xml <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="_assert1" Version="2.0" IssueInstant="2026-06-01T12:00:00Z">
  <Issuer>https://idp.example</Issuer>
  <Subject>
    <NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">user@example.com</NameID>
  </Subject>
  <ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
    <ds:SignedInfo>
      <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
      <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>
      <ds:Reference URI="#_assert1">
        <ds:Transforms>
          <ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
          <ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
        </ds:Transforms>
        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
        <ds:DigestValue/>
      </ds:Reference>
    </ds:SignedInfo>
    <ds:SignatureValue/>
  </ds:Signature>
  <AttributeStatement>
    <Attribute Name="email" FriendlyName="Email"><AttributeValue>user@example.com</AttributeValue></Attribute>
  </AttributeStatement>
</Assertion>
XML
xmlsec1 --sign --lax-key-search --privkey-pem "$K/rsa.key,$K/rsa.crt" --output assertion_rsa256.xml --id-attr:ID Assertion /tmp/assert_default.xml

cat > /tmp/assert_prefixed.xml <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" ID="_assert512" Version="2.0" IssueInstant="2026-06-01T12:00:00Z">
  <saml:Issuer>https://idp.example</saml:Issuer>
  <ds:Signature>
    <ds:SignedInfo>
      <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
      <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha512"/>
      <ds:Reference URI="#_assert512">
        <ds:Transforms>
          <ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
          <ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
        </ds:Transforms>
        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha512"/>
        <ds:DigestValue/>
      </ds:Reference>
    </ds:SignedInfo>
    <ds:SignatureValue/>
  </ds:Signature>
  <saml:AttributeStatement>
    <saml:Attribute Name="role" FriendlyName="Role"><saml:AttributeValue>admin</saml:AttributeValue></saml:Attribute>
  </saml:AttributeStatement>
</saml:Assertion>
XML
xmlsec1 --sign --lax-key-search --privkey-pem "$K/rsa.key,$K/rsa.crt" --output assertion_rsa512.xml --id-attr:ID Assertion /tmp/assert_prefixed.xml

cat > /tmp/assert_inc.xml <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<Envelope xmlns="urn:wrapper" xmlns:unused="urn:unused" xmlns:ext="urn:ext">
  <Assertion xmlns="urn:oasis:names:tc:SAML:2.0:assertion" ID="_assert_inc" Version="2.0" IssueInstant="2026-06-01T12:00:00Z" ext:note="line1&#xD;line2&#xA;tab&#x9;end &amp; &lt; &gt; &quot; &apos;">
    <Issuer>https://idp.example</Issuer>
    <ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#">
      <ds:SignedInfo>
        <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#">
          <ec:InclusiveNamespaces xmlns:ec="http://www.w3.org/2001/10/xml-exc-c14n#" PrefixList="unused ext"/>
        </ds:CanonicalizationMethod>
        <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha384"/>
        <ds:Reference URI="#_assert_inc">
          <ds:Transforms>
            <ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
            <ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#">
              <ec:InclusiveNamespaces xmlns:ec="http://www.w3.org/2001/10/xml-exc-c14n#" PrefixList="unused ext"/>
            </ds:Transform>
          </ds:Transforms>
          <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#sha384"/>
          <ds:DigestValue/>
        </ds:Reference>
      </ds:SignedInfo>
      <ds:SignatureValue/>
    </ds:Signature>
    <AttributeStatement>
      <Attribute Name="note" FriendlyName="Note"><AttributeValue>text &lt;tag&gt; &amp; "quote" 'apos' &#xD;&#xA;&#x9; end</AttributeValue></Attribute>
    </AttributeStatement>
  </Assertion>
</Envelope>
XML
xmlsec1 --sign --lax-key-search --privkey-pem "$K/rsa.key,$K/rsa.crt" --output assertion_rsa384_inc.xml --id-attr:ID Assertion /tmp/assert_inc.xml

cat > /tmp/assert_ec.xml <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" ID="_assert_ec" Version="2.0" IssueInstant="2026-06-01T12:00:00Z">
  <saml:Issuer>https://idp.example</saml:Issuer>
  <ds:Signature>
    <ds:SignedInfo>
      <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
      <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"/>
      <ds:Reference URI="#_assert_ec">
        <ds:Transforms>
          <ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
          <ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
        </ds:Transforms>
        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
        <ds:DigestValue/>
      </ds:Reference>
    </ds:SignedInfo>
    <ds:SignatureValue/>
  </ds:Signature>
  <saml:AttributeStatement>
    <saml:Attribute Name="email" FriendlyName="Email"><saml:AttributeValue>ec@example.com</saml:AttributeValue></saml:Attribute>
  </saml:AttributeStatement>
</saml:Assertion>
XML
xmlsec1 --sign --lax-key-search --privkey-pem "$K/ec.key,$K/ec.crt" --output assertion_ecdsa256.xml --id-attr:ID Assertion /tmp/assert_ec.xml

xmlsec1 --sign --lax-key-search --privkey-pem "$K/rsa2.key,$K/rsa2.crt" --output assertion_wrong_key.xml --id-attr:ID Assertion /tmp/assert_default.xml
xmlsec1 --sign --lax-key-search --privkey-pem "$K/rsa1024.key,$K/rsa1024.crt" --output assertion_rsa1024.xml --id-attr:ID Assertion /tmp/assert_default.xml

# Signature by another key, with that key's certificate in KeyInfo only.
RSA2_B64=$(base64 < rsa2.der | tr -d '\n')
sed "s|</ds:SignatureValue>|</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${RSA2_B64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>|" assertion_wrong_key.xml > key_info_only.xml

# ---------- SAML Response templates ----------
cat > /tmp/resp_base.xml <<'XML'
<?xml version="1.0" encoding="UTF-8"?>
<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" ID="_resp1" Version="2.0" IssueInstant="2026-06-01T12:00:00Z" Destination="https://sp.example/acs" InResponseTo="_req123">
  <saml:Issuer>https://idp.example</saml:Issuer>
  <ds:Signature>
    <ds:SignedInfo>
      <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
      <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#rsa-sha256"/>
      <ds:Reference URI="#_resp1">
        <ds:Transforms>
          <ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
          <ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
        </ds:Transforms>
        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
        <ds:DigestValue/>
      </ds:Reference>
    </ds:SignedInfo>
    <ds:SignatureValue/>
  </ds:Signature>
  <samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>
  <saml:Assertion ID="_assert1" Version="2.0" IssueInstant="2026-06-01T12:00:00Z">
    <saml:Issuer>https://idp.example</saml:Issuer>
    <saml:Subject>
      <saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">user@example.com</saml:NameID>
      <saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer">
        <saml:SubjectConfirmationData NotOnOrAfter="2026-06-01T12:05:00Z" Recipient="https://sp.example/acs" InResponseTo="_req123"/>
      </saml:SubjectConfirmation>
    </saml:Subject>
    <saml:Conditions NotBefore="2026-06-01T11:55:00Z" NotOnOrAfter="2026-06-01T12:05:00Z">
      <saml:AudienceRestriction><saml:Audience>https://sp.example</saml:Audience></saml:AudienceRestriction>
    </saml:Conditions>
    <saml:AuthnStatement AuthnInstant="2026-06-01T12:00:00Z" SessionIndex="_session1" SessionNotOnOrAfter="2026-06-01T12:30:00Z"/>
    <saml:AttributeStatement>
      <saml:Attribute Name="email" FriendlyName="Email"><saml:AttributeValue>user@example.com</saml:AttributeValue></saml:Attribute>
      <saml:Attribute Name="role" FriendlyName="Role"><saml:AttributeValue>admin</saml:AttributeValue><saml:AttributeValue>user</saml:AttributeValue></saml:Attribute>
      <saml:Attribute Name="note" FriendlyName="Note"><saml:AttributeValue>line1&#xD;line2&#xA;tab&#x9;end &lt;&amp;&gt;</saml:AttributeValue></saml:Attribute>
    </saml:AttributeStatement>
  </saml:Assertion>
</samlp:Response>
XML

sign_response() {
  in=$1
  out=$2
  xmlsec1 --sign --lax-key-search --privkey-pem "$K/rsa.key,$K/rsa.crt" --output "$out" --id-attr:ID Response --id-attr:ID Assertion "$in"
}

sign_response /tmp/resp_base.xml response_rsa256.xml

# Assertion-signed Response with ECDSA P-256 (Response itself unsigned).
sed '/<ds:Signature>/,/<\/ds:Signature>/d' /tmp/resp_base.xml > /tmp/resp_assert_sig.xml
cat > /tmp/sig_ec_assert.xml <<'XML'
  <ds:Signature>
    <ds:SignedInfo>
      <ds:CanonicalizationMethod Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
      <ds:SignatureMethod Algorithm="http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256"/>
      <ds:Reference URI="#_assert1">
        <ds:Transforms>
          <ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/>
          <ds:Transform Algorithm="http://www.w3.org/2001/10/xml-exc-c14n#"/>
        </ds:Transforms>
        <ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/>
        <ds:DigestValue/>
      </ds:Reference>
    </ds:SignedInfo>
    <ds:SignatureValue/>
  </ds:Signature>
XML
# Insert the Signature right after the Assertion's Issuer.
awk 'BEGIN{while ((getline line < "/tmp/sig_ec_assert.xml") > 0) sig=sig line "\n"} /<saml:Issuer>https:\/\/idp.example<\/saml:Issuer>/{print; if (++n == 2) printf "%s", sig; next} {print}' /tmp/resp_assert_sig.xml > /tmp/resp_ec_tmpl.xml
xmlsec1 --sign --lax-key-search --privkey-pem "$K/ec.key,$K/ec.crt" --output response_ecdsa.xml --id-attr:ID Assertion /tmp/resp_ec_tmpl.xml

# Semantic variants (all signed by the trusted RSA key).
sed 's#https://sp.example</saml:Audience>#https://other.example</saml:Audience>#' /tmp/resp_base.xml > /tmp/bad_audience.xml
sign_response /tmp/bad_audience.xml bad_audience.xml

sed 's#Destination="https://sp.example/acs"#Destination="https://other.example/acs"#' /tmp/resp_base.xml > /tmp/bad_destination.xml
sign_response /tmp/bad_destination.xml bad_destination.xml

sed 's#Recipient="https://sp.example/acs"#Recipient="https://other.example/acs"#' /tmp/resp_base.xml > /tmp/bad_recipient.xml
sign_response /tmp/bad_recipient.xml bad_recipient.xml

sed 's#InResponseTo="_req123"#InResponseTo="_other"#g' /tmp/resp_base.xml > /tmp/bad_inresponseto.xml
sign_response /tmp/bad_inresponseto.xml bad_inresponseto.xml

sed 's#NotBefore="2026-06-01T11:55:00Z"#NotBefore="2025-01-01T00:00:00Z"#; s#NotOnOrAfter="2026-06-01T12:05:00Z"#NotOnOrAfter="2025-01-01T00:05:00Z"#g' /tmp/resp_base.xml > /tmp/expired.xml
sign_response /tmp/expired.xml expired.xml

sed 's#NotBefore="2026-06-01T11:55:00Z"#NotBefore="2027-01-01T00:00:00Z"#; s#NotOnOrAfter="2026-06-01T12:05:00Z"#NotOnOrAfter="2027-01-01T00:05:00Z"#g' /tmp/resp_base.xml > /tmp/not_yet_valid.xml
sign_response /tmp/not_yet_valid.xml not_yet_valid.xml

sed 's#>user@example.com</saml:NameID>#> </saml:NameID>#' /tmp/resp_base.xml > /tmp/empty_name_id.xml
sign_response /tmp/empty_name_id.xml empty_name_id.xml

# NotBefore and Destination are optional in the standard; a signed Response needs Destination.
sed 's# NotBefore="2026-06-01T11:55:00Z"##' /tmp/resp_base.xml > /tmp/no_not_before.xml
sign_response /tmp/no_not_before.xml no_not_before.xml
sed 's# Destination="https://sp.example/acs"##' /tmp/resp_base.xml > /tmp/no_destination.xml
sign_response /tmp/no_destination.xml no_destination.xml

# IdP-initiated: no InResponseTo anywhere.
sed 's# InResponseTo="_req123"##g; s# InResponseTo="_req123"##g' /tmp/resp_base.xml > /tmp/idp_initiated.xml
sign_response /tmp/idp_initiated.xml idp_initiated.xml

# Two Assertions in one signed Response.
awk '{print} /<\/saml:Assertion>/{print "  <saml:Assertion ID=\"_assert2\" Version=\"2.0\" IssueInstant=\"2026-06-01T12:00:00Z\"><saml:Issuer>https://idp.example</saml:Issuer></saml:Assertion>"}' /tmp/resp_base.xml > /tmp/two_assertions.xml
sign_response /tmp/two_assertions.xml two_assertions.xml

# Unsigned Response and one with an EncryptedAssertion.
sed '/<ds:Signature>/,/<\/ds:Signature>/d' /tmp/resp_base.xml > unsigned_response.xml
sed '/<saml:Assertion /,/<\/saml:Assertion>/d' unsigned_response.xml | sed 's#</samlp:Response>#<saml:EncryptedAssertion><x:EncryptedData xmlns:x="urn:example:enc"/></saml:EncryptedAssertion></samlp:Response>#' > encrypted_assertion.xml

# SHA-1 algorithm identifiers (xmlsec1 refuses to create new SHA-1 signatures).
sed 's#xmldsig-more\#rsa-sha256#xmldsig\#rsa-sha1#; s#xmlenc\#sha256#xmldsig\#sha1#' response_rsa256.xml > sha1_response.xml

# A Response signed with the second key, carrying that key's cert in KeyInfo only.
RSA2_B64=$(base64 < rsa2.der | tr -d '\n')
sed "s|</ds:SignatureValue>|</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>${RSA2_B64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>|" /tmp/resp_base.xml > /tmp/keyinfo_tmpl.xml
xmlsec1 --sign --lax-key-search --privkey-pem "$K/rsa2.key,$K/rsa2.crt" --output response_key_info_only.xml --id-attr:ID Response --id-attr:ID Assertion /tmp/keyinfo_tmpl.xml

# ---------- metadata ----------
RSA_B64=$(base64 < rsa.der | tr -d '\n')
EC_B64=$(base64 < ec.der | tr -d '\n')
RSA2_B64=$(base64 < rsa2.der | tr -d '\n')
cat > metadata_idp.xml <<XML
<?xml version="1.0" encoding="UTF-8"?>
<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" entityID="https://idp.example" validUntil="2030-01-01T00:00:00Z">
  <md:IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <md:KeyDescriptor use="signing">
      <ds:KeyInfo><ds:X509Data><ds:X509Certificate>${RSA_B64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
    </md:KeyDescriptor>
    <md:KeyDescriptor>
      <ds:KeyInfo><ds:X509Data><ds:X509Certificate>${EC_B64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
    </md:KeyDescriptor>
    <md:KeyDescriptor use="encryption">
      <ds:KeyInfo><ds:X509Data><ds:X509Certificate>${RSA2_B64}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>
    </md:KeyDescriptor>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/sso/redirect"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="https://idp.example/sso/post"/>
    <md:SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:SOAP" Location="https://idp.example/sso/soap"/>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:2.0:nameid-format:persistent</md:NameIDFormat>
    <md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>
  </md:IDPSSODescriptor>
</md:EntityDescriptor>
XML

chown "$OWNER" /w/*
ls -1 /w
INNER
