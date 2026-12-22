/** biome-ignore-all lint/style/useNamingConvention: Trivy JSON uses PascalCase fields */
import { describe, expect, it } from 'vitest';
import { buildComment } from './trivy-report.mjs';

describe('buildComment', () => {
  it('reports a clean scan', () => {
    const comment = buildComment({ Results: [] });
    expect(comment).toContain('| Vulnerabilities | 0 | 0 | 0 |');
    expect(comment).toContain('No vulnerabilities or misconfigurations found.');
  });

  it('sorts by severity, escapes table cells and links IDs', () => {
    const report = {
      Results: [
        {
          Target: 'package.json',
          Vulnerabilities: [
            {
              VulnerabilityID: 'CVE-2',
              Severity: 'HIGH',
              PkgName: 'pkg-b',
              InstalledVersion: '1.0.0',
            },
            {
              VulnerabilityID: 'CVE-1',
              Severity: 'CRITICAL',
              PkgName: 'pkg-a',
              InstalledVersion: '1.0.0',
              FixedVersion: '1.2.0',
              Title: 'bad | title\nnext line',
              PrimaryURL: 'https://example.com/CVE-1',
            },
          ],
        },
      ],
    };
    const comment = buildComment(report);
    expect(comment).toContain('| Vulnerabilities | 1 | 1 | 2 |');
    const criticalRow =
      '| CRITICAL | [CVE-1](https://example.com/CVE-1) | pkg-a | 1.0.0 | 1.2.0 | bad \\| title next line |';
    expect(comment).toContain(criticalRow);
    expect(comment.indexOf('CVE-1')).toBeLessThan(comment.indexOf('CVE-2'));
  });

  it('truncates long tables and says where the rest is', () => {
    const vulnerabilities = Array.from({ length: 101 }, (_, index) => ({
      VulnerabilityID: `CVE-${index}`,
      Severity: 'HIGH',
      PkgName: 'pkg',
      InstalledVersion: '1.0.0',
    }));
    const comment = buildComment({
      Results: [{ Target: 'package.json', Vulnerabilities: vulnerabilities }],
    });
    expect(comment).toContain('Showing first 100 of 101');
    expect(comment).not.toContain('CVE-100');
  });
});
