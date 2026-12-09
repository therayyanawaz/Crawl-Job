/**
 * W17 — one mapping from a provider Job to the pipeline record.
 *
 * Adapters keep the facts they actually read (source id, apply URL, description
 * format, locations, compensation). This mapping carries them into the shared
 * record instead of dropping everything the table did not have before.
 */

import type { Job } from '../providers/_types.js';
import type { RawJobListing } from '../sources/types.js';

export function providerJobToRawListing(job: Job): RawJobListing {
    return {
        title: job.title,
        url: job.url,
        company: job.company ?? 'Unknown Company',
        description: job.description ?? '',
        location: job.location,
        salary: job.salary,
        jobType: job.jobType,
        experience: job.experience,
        postedDate: job.postedAt ? new Date(job.postedAt).toISOString() : undefined,
        updatedDate: job.updatedAt ? new Date(job.updatedAt).toISOString() : undefined,
        source: job.source,
        sourceTier: 'direct_crawl',
        platformJobId: job.sourceJobId,
        applyUrl: job.applyUrl,
        descriptionFormat: job.descriptionFormat,
        remoteMode: job.remoteMode,
        locations: job.locations,
        compensation: job.compensation,
    };
}
