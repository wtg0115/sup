/* UID failure is injected into this test executable, never into production. */
#include "relay.h"
#include <assert.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
static uid_t other_uid(void) { return geteuid()==0?1:0; }
static uid_t (*uid_read)(void)=geteuid;
static uid_t observed_uid(void) { return uid_read(); }
#define geteuid observed_uid
#include "files.c"
#undef geteuid

int main(int argc,char **argv) {
    assert(argc==2);int root=control_directory(argv[1],true);assert(root>=0);
    assert(mkdirat(root,"original",0700)==0);
    int dir=openat(root,"original",O_RDONLY|O_DIRECTORY|O_CLOEXEC);assert(dir>=0);
    const char wire[]="{\"id\":\"C\",\"nonce\":\"N\",\"lock_id\":\"L\",\"backspaces\":1}";
    Json *value=json_parse((const unsigned char *)wire,sizeof wire-1);assert(value);
    assert(save_atomic(dir,"clear-request.json",value));
    Snapshot snapshot;assert(read_snapshot(dir,"clear-request.json",S_CLEAR,&snapshot)==SNAP_OK);
    uid_read=other_uid;
    assert(control_directory(argv[1],true)<0);
    Snapshot rejected;assert(read_snapshot(dir,"clear-request.json",S_CLEAR,&rejected)==SNAP_INVALID);
    assert(!snapshot_unchanged(dir,"clear-request.json",&snapshot));
    uid_read=geteuid;
    assert(snapshot_unchanged(dir,"clear-request.json",&snapshot));
    /* Rename the opened parent and put a different directory at its old name. */
    assert(renameat(root,"original",root,"moved")==0 && mkdirat(root,"original",0700)==0);
    int replacement=openat(root,"original",O_RDONLY|O_DIRECTORY|O_CLOEXEC);assert(replacement>=0);
    assert(save_atomic(replacement,"clear-request.json",value));
    assert(snapshot_unchanged(dir,"clear-request.json",&snapshot));
    assert(!snapshot_unchanged(replacement,"clear-request.json",&snapshot));
    assert(save_atomic(dir,"receipt.json",value));
    struct stat st;assert(fstatat(replacement,"receipt.json",&st,AT_SYMLINK_NOFOLLOW)<0);
    assert(fstatat(dir,"receipt.json",&st,AT_SYMLINK_NOFOLLOW)==0);
    snapshot_free(&snapshot);json_free(value);close(replacement);close(dir);close(root);
    puts("uid and anchored parent passed");return 0;
}
