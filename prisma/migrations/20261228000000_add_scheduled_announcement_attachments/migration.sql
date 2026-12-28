-- CreateTable
CREATE TABLE "ScheduledAnnouncementAttachment" (
    "id" TEXT NOT NULL,
    "announcementId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "data" BYTEA NOT NULL,

    CONSTRAINT "ScheduledAnnouncementAttachment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ScheduledAnnouncementAttachment_announcementId_idx" ON "ScheduledAnnouncementAttachment"("announcementId");

-- AddForeignKey
ALTER TABLE "ScheduledAnnouncementAttachment" ADD CONSTRAINT "ScheduledAnnouncementAttachment_announcementId_fkey" FOREIGN KEY ("announcementId") REFERENCES "ScheduledAnnouncement"("id") ON DELETE CASCADE ON UPDATE CASCADE;
