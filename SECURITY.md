# Privacy and vulnerability reports

Research Hub is a single-user local tool. Each connected MCP client can read the shared notebook and write evidence, feedback and study progress. The dashboard listens on 127.0.0.1 without user accounts. Keep it on your machine and connect only trusted clients.

- Store public, non-sensitive information. The database, exported Markdown and vector cache are ordinary local files. Protect them with your operating system's access controls.
- Review sources before adding them. Treat excerpts, titles and retrieved content as untrusted text. A citation records where a claim came from. It does not certify the claim.
- The model setup script contacts Hugging Face. The host assistant controls its own network access and may send context to external services. Review your client's settings before using private information.
- Keep credentials, client settings and notebooks out of commits and support requests. If you use a custom `RESEARCH_HOME`, put it outside any Git checkout.

For sensitive problems, use GitHub's private vulnerability reporting feature if available. Otherwise, request a private contact channel in a public issue without posting the sensitive details. Include a minimal reproduction with synthetic data when reporting privately.
